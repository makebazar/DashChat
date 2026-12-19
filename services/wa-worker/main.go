package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"net"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"golang.org/x/net/proxy"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

type WorkerCommand struct {
	Type        string                 `json:"type"`
	AccountID   string                 `json:"accountId"`
	WorkspaceID string                 `json:"workspaceId"`
	Payload     map[string]interface{} `json:"payload"`
}

type WorkerEvent struct {
	Type        string                 `json:"type"`
	Channel     string                 `json:"channel"`
	AccountID   string                 `json:"accountId"`
	WorkspaceID string                 `json:"workspaceId"`
	Payload     map[string]interface{} `json:"payload"`
}

type SessionEntry struct {
	AccountID    string
	WorkspaceID  string
	Client       *whatsmeow.Client
	Cancel       context.CancelFunc
	LastMu       sync.Mutex
	LastIncoming map[string]types.MessageID
}

type SessionMeta struct {
	AccountID   string `json:"accountId"`
	WorkspaceID string `json:"workspaceId"`
	ProxyURL    string `json:"proxyUrl,omitempty"`
}

type Manager struct {
	rdb      *redis.Client
	dataDir  string
	mu       sync.RWMutex
	sessions map[string]*SessionEntry
}

func NewManager(rdb *redis.Client, dataDir string) *Manager {
	_ = os.MkdirAll(dataDir, 0o755)
	return &Manager{
		rdb:      rdb,
		dataDir:  dataDir,
		sessions: make(map[string]*SessionEntry),
	}
}

func (m *Manager) publish(ctx context.Context, evt WorkerEvent) {
	evt.Channel = "WHATSAPP"
	raw, err := json.Marshal(evt)
	if err != nil {
		log.Printf("[wa-worker] marshal event error: %v", err)
		return
	}
	if err := m.rdb.Publish(ctx, "worker:events", raw).Err(); err != nil {
		log.Printf("[wa-worker] redis publish error: %v", err)
	}
}

func (m *Manager) saveMeta(meta SessionMeta) {
	raw, _ := json.Marshal(meta)
	_ = os.WriteFile(filepath.Join(m.dataDir, meta.AccountID+".meta.json"), raw, 0o600)
}

func (m *Manager) restoreSavedSessions(ctx context.Context) {
	entries, err := os.ReadDir(m.dataDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".meta.json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(m.dataDir, entry.Name()))
		if err != nil {
			continue
		}
		var meta SessionMeta
		if err := json.Unmarshal(raw, &meta); err != nil || meta.AccountID == "" {
			continue
		}
		log.Printf("[wa-worker] Restoring saved session %s", meta.AccountID)
		go m.connectSession(ctx, meta.AccountID, meta.WorkspaceID, meta.ProxyURL)
	}
}

// ipv4SocksDialer resolves dual-stack domains (like web.whatsapp.com) to IPv4
// locally before dialing through SOCKS5. Many IPv4-only residential/pool proxies
// (e.g. proxy.market) return SOCKS5 0x04 "host unreachable" when asked to connect
// to a domain name that resolves to IPv6 or when remote DNS fails.
type ipv4SocksDialer struct {
	base proxy.Dialer
}

func (d *ipv4SocksDialer) dialBase(ctx context.Context, network, addr string) (net.Conn, error) {
	if cd, ok := d.base.(proxy.ContextDialer); ok {
		return cd.DialContext(ctx, network, addr)
	}
	return d.base.Dial(network, addr)
}

func (d *ipv4SocksDialer) Dial(network, addr string) (net.Conn, error) {
	return d.DialContext(context.Background(), network, addr)
}

func (d *ipv4SocksDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err == nil && net.ParseIP(host) == nil {
		resolveCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ips, dnsErr := net.DefaultResolver.LookupIP(resolveCtx, "ip4", host)
		cancel()
		if dnsErr == nil && len(ips) > 0 {
			var lastErr error
			for _, ip := range ips {
				conn, dialErr := d.dialBase(ctx, "tcp4", net.JoinHostPort(ip.String(), port))
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
			}
			// Fallback to letting the proxy resolve the domain itself
			if conn, dialErr := d.dialBase(ctx, network, addr); dialErr == nil {
				return conn, nil
			} else if lastErr != nil {
				return nil, lastErr
			} else {
				return nil, dialErr
			}
		}
	}
	return d.dialBase(ctx, network, addr)
}

func configureClientProxy(client *whatsmeow.Client, proxyURL string) error {
	trimmed := strings.TrimSpace(proxyURL)
	if trimmed == "" {
		return nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return err
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "socks5" || scheme == "socks5h" {
		// Normalize socks5h -> socks5 so x/net/proxy.FromURL accepts it
		if scheme == "socks5h" {
			uCopy := *parsed
			uCopy.Scheme = "socks5"
			parsed = &uCopy
		}
		forward := &net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		baseDialer, err := proxy.FromURL(parsed, forward)
		if err != nil {
			return err
		}
		client.SetSOCKSProxy(&ipv4SocksDialer{base: baseDialer})
		return nil
	}
	return client.SetProxyAddress(trimmed)
}

func (m *Manager) connectSession(rootCtx context.Context, accountID, workspaceID, proxyURL string) {
	m.disconnectSession(accountID)

	sessionCtx, cancel := context.WithCancel(rootCtx)
	dbPath := filepath.Join(m.dataDir, accountID+".db")
	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", dbPath)

	container, err := sqlstore.New(sessionCtx, "sqlite", dsn, waLog.Noop)
	if err != nil {
		cancel()
		m.publish(rootCtx, WorkerEvent{
			Type:        "session.status",
			AccountID:   accountID,
			WorkspaceID: workspaceID,
			Payload:     map[string]interface{}{"status": "ERROR", "error": err.Error()},
		})
		return
	}

	deviceStore, err := container.GetFirstDevice(sessionCtx)
	if err != nil {
		cancel()
		m.publish(rootCtx, WorkerEvent{
			Type:        "session.status",
			AccountID:   accountID,
			WorkspaceID: workspaceID,
			Payload:     map[string]interface{}{"status": "ERROR", "error": err.Error()},
		})
		return
	}

	client := whatsmeow.NewClient(deviceStore, waLog.Noop)
	if proxyURL != "" {
		if err := configureClientProxy(client, proxyURL); err != nil {
			log.Printf("[wa-worker] Failed to set proxy for %s: %v", accountID, err)
		}
	}

	m.saveMeta(SessionMeta{
		AccountID:   accountID,
		WorkspaceID: workspaceID,
		ProxyURL:    proxyURL,
	})

	client.AddEventHandler(func(rawEvt interface{}) {
		switch v := rawEvt.(type) {
		case *events.Connected:
			phone := ""
			if client.Store.ID != nil {
				phone = "+" + client.Store.ID.User
			}
			_ = client.SendPresence(sessionCtx, types.PresenceAvailable)
			m.publish(rootCtx, WorkerEvent{
				Type:        "session.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     map[string]interface{}{"status": "CONNECTED", "phone": phone},
			})

		case *events.LoggedOut:
			m.publish(rootCtx, WorkerEvent{
				Type:        "session.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     map[string]interface{}{"status": "DISCONNECTED", "error": "Logged out from WhatsApp"},
			})

		case *events.Message:
			if v.Info.IsFromMe || v.Info.IsGroup {
				return
			}
			innerMsg := unwrapMessage(v.Message)
			body := extractText(innerMsg)
			imgMsg := innerMsg.GetImageMessage()
			docMsg := innerMsg.GetDocumentMessage()
			if body == "" && imgMsg != nil {
				body = imgMsg.GetCaption()
			}
			if body == "" && docMsg != nil {
				body = docMsg.GetCaption()
			}

			var mediaB64, mediaMime, mediaName string
			if imgMsg != nil {
				if raw, err := client.Download(sessionCtx, imgMsg); err == nil && len(raw) > 0 && len(raw) <= 8*1024*1024 {
					mediaB64 = base64.StdEncoding.EncodeToString(raw)
					mediaMime = imgMsg.GetMimetype()
					if mediaMime == "" {
						mediaMime = "image/jpeg"
					}
					mediaName = "photo.jpg"
				} else if err != nil {
					log.Printf("[wa-worker] Failed to download incoming image: %v", err)
				}
			} else if docMsg != nil && docMsg.GetFileLength() <= 8*1024*1024 {
				if raw, err := client.Download(sessionCtx, docMsg); err == nil && len(raw) > 0 {
					mediaB64 = base64.StdEncoding.EncodeToString(raw)
					mediaMime = docMsg.GetMimetype()
					if mediaMime == "" {
						mediaMime = "application/octet-stream"
					}
					mediaName = docMsg.GetFileName()
					if mediaName == "" {
						mediaName = "document"
					}
				} else if err != nil {
					log.Printf("[wa-worker] Failed to download incoming document: %v", err)
				}
			}

			if body == "" && mediaB64 == "" {
				return
			}
			resolvedJID := v.Info.Sender.ToNonAD()
			if resolvedJID.Server == types.HiddenUserServer {
				if v.Info.SenderAlt.Server == types.DefaultUserServer && v.Info.SenderAlt.User != "" {
					resolvedJID = v.Info.SenderAlt.ToNonAD()
				} else if v.Info.Chat.Server == types.DefaultUserServer && v.Info.Chat.User != "" {
					resolvedJID = v.Info.Chat.ToNonAD()
				} else if client.Store != nil && client.Store.LIDs != nil {
					if pn, err := client.Store.LIDs.GetPNForLID(sessionCtx, resolvedJID); err == nil && pn.User != "" {
						resolvedJID = pn.ToNonAD()
					}
				}
			}

			senderNonAD := resolvedJID.String()
			m.mu.RLock()
			if se, ok := m.sessions[accountID]; ok {
				se.LastMu.Lock()
				se.LastIncoming[senderNonAD] = v.Info.ID
				se.LastMu.Unlock()
			}
			m.mu.RUnlock()

			senderPhone := "+" + resolvedJID.User
			if resolvedJID.Server == types.HiddenUserServer {
				// Keep clear prefix if LID could not be mapped to a phone number yet
				senderPhone = "wa:" + resolvedJID.User
			}
			payload := map[string]interface{}{
				"phone":            senderPhone,
				"senderName":       v.Info.PushName,
				"senderExternalId": senderNonAD,
				"externalId":       v.Info.ID,
				"body":             body,
			}
			if mediaB64 != "" {
				payload["mediaBase64"] = mediaB64
				payload["mediaMime"] = mediaMime
				payload["mediaName"] = mediaName
			}
			m.publish(rootCtx, WorkerEvent{
				Type:        "message.incoming",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     payload,
			})

		case *events.Receipt:
			if v.IsGroup || len(v.MessageIDs) == 0 {
				return
			}
			var st string
			switch v.Type {
			case types.ReceiptTypeRead, types.ReceiptTypeReadSelf:
				st = "READ"
			case types.ReceiptTypeDelivered:
				st = "DELIVERED"
			default:
				return
			}
			ids := make([]string, 0, len(v.MessageIDs))
			for _, id := range v.MessageIDs {
				ids = append(ids, string(id))
			}
			m.publish(rootCtx, WorkerEvent{
				Type:        "message.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload: map[string]interface{}{
					"status":      st,
					"externalIds": ids,
				},
			})
		}
	})

	m.mu.Lock()
	m.sessions[accountID] = &SessionEntry{
		AccountID:    accountID,
		WorkspaceID:  workspaceID,
		Client:       client,
		Cancel:       cancel,
		LastIncoming: make(map[string]types.MessageID),
	}
	m.mu.Unlock()

	if client.Store.ID == nil {
		qrChan, err := client.GetQRChannel(sessionCtx)
		if err != nil {
			m.publish(rootCtx, WorkerEvent{
				Type:        "session.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     map[string]interface{}{"status": "ERROR", "error": err.Error()},
			})
			return
		}
		if err := client.Connect(); err != nil {
			m.publish(rootCtx, WorkerEvent{
				Type:        "session.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     map[string]interface{}{"status": "ERROR", "error": err.Error()},
			})
			return
		}
		go func() {
			for item := range qrChan {
				if item.Event == "code" {
					m.publish(rootCtx, WorkerEvent{
						Type:        "session.qr",
						AccountID:   accountID,
						WorkspaceID: workspaceID,
						Payload:     map[string]interface{}{"qr": item.Code},
					})
				} else if item.Event == "timeout" {
					m.publish(rootCtx, WorkerEvent{
						Type:        "session.status",
						AccountID:   accountID,
						WorkspaceID: workspaceID,
						Payload:     map[string]interface{}{"status": "DISCONNECTED", "error": "QR code expired"},
					})
				}
			}
		}()
	} else {
		if err := client.Connect(); err != nil {
			m.publish(rootCtx, WorkerEvent{
				Type:        "session.status",
				AccountID:   accountID,
				WorkspaceID: workspaceID,
				Payload:     map[string]interface{}{"status": "ERROR", "error": err.Error()},
			})
		}
	}
}

func (m *Manager) disconnectSession(accountID string) {
	m.mu.Lock()
	entry, ok := m.sessions[accountID]
	if ok {
		delete(m.sessions, accountID)
	}
	m.mu.Unlock()

	if ok {
		entry.Cancel()
		entry.Client.Disconnect()
	}
}

func (m *Manager) checkContacts(ctx context.Context, cmd WorkerCommand) {
	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		return
	}

	rawPhones, ok := cmd.Payload["phones"].([]interface{})
	if !ok || len(rawPhones) == 0 {
		return
	}

	phones := make([]string, 0, len(rawPhones))
	for _, p := range rawPhones {
		if s, ok := p.(string); ok && s != "" {
			phones = append(phones, s)
		}
	}

	// Check in small chunks of 25 with human-like 12-20s pauses to avoid WhatsApp rate limits
	const chunkSize = 25
	for i := 0; i < len(phones); i += chunkSize {
		end := i + chunkSize
		if end > len(phones) {
			end = len(phones)
		}
		chunk := phones[i:end]
		resp, err := entry.Client.IsOnWhatsApp(ctx, chunk)
		if err != nil {
			log.Printf("[wa-worker] IsOnWhatsApp error: %v", err)
			time.Sleep(30 * time.Second)
			continue
		}
		results := make([]map[string]interface{}, 0, len(resp))
		for _, r := range resp {
			results = append(results, map[string]interface{}{
				"phone":      r.Query,
				"exists":     r.IsIn,
				"externalId": r.JID.String(),
			})
		}
		m.publish(ctx, WorkerEvent{
			Type:        "contacts.check_result",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload:     map[string]interface{}{"results": results},
		})
		if end < len(phones) {
			pauseSec := 12 + rand.Intn(9)
			time.Sleep(time.Duration(pauseSec) * time.Second)
		}
	}
}

func (m *Manager) sendMessage(ctx context.Context, cmd WorkerCommand) {
	messageID, _ := cmd.Payload["messageId"].(string)
	recipientID, _ := cmd.Payload["recipientId"].(string)
	phone, _ := cmd.Payload["phone"].(string)
	waJidStr, _ := cmd.Payload["waJid"].(string)
	body, _ := cmd.Payload["body"].(string)
	mediaBase64, _ := cmd.Payload["mediaBase64"].(string)
	mediaName, _ := cmd.Payload["mediaName"].(string)
	mediaMime, _ := cmd.Payload["mediaMime"].(string)

	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		m.publish(ctx, WorkerEvent{
			Type:        "session.status",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload: map[string]interface{}{
				"status": "ERROR",
				"error":  "Сессия WhatsApp не подключена (проверьте прокси или переподключите QR)",
			},
		})
		m.publish(ctx, WorkerEvent{
			Type:        "message.ack",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload: map[string]interface{}{
				"messageId":   messageID,
				"recipientId": recipientID,
				"ok":          false,
				"error":       "WhatsApp session is not connected",
			},
		})
		return
	}

	var targetJID types.JID
	var err error
	if waJidStr != "" {
		targetJID, err = types.ParseJID(waJidStr)
	}
	if err != nil || targetJID.User == "" {
		digits := strings.TrimPrefix(phone, "+")
		if digits == "" {
			m.publish(ctx, WorkerEvent{
				Type:        "message.ack",
				AccountID:   cmd.AccountID,
				WorkspaceID: cmd.WorkspaceID,
				Payload: map[string]interface{}{
					"messageId":   messageID,
					"recipientId": recipientID,
					"ok":          false,
					"error":       "Некорректный номер телефона",
				},
			})
			return
		}
		// Verify number is actually registered on WhatsApp before sending
		checkResp, checkErr := entry.Client.IsOnWhatsApp(ctx, []string{"+" + digits})
		if checkErr == nil && len(checkResp) > 0 {
			if !checkResp[0].IsIn {
				m.publish(ctx, WorkerEvent{
					Type:        "message.ack",
					AccountID:   cmd.AccountID,
					WorkspaceID: cmd.WorkspaceID,
					Payload: map[string]interface{}{
						"messageId":   messageID,
						"recipientId": recipientID,
						"ok":          false,
						"error":       "Номер не зарегистрирован в WhatsApp",
					},
				})
				return
			}
			targetJID = checkResp[0].JID
		} else {
			targetJID = types.NewJID(digits, types.DefaultUserServer)
		}
	}

	var waMsg *waE2E.Message
	if mediaBase64 != "" {
		rawB64 := mediaBase64
		if idx := strings.Index(rawB64, ","); idx != -1 {
			rawB64 = rawB64[idx+1:]
		}
		fileBytes, decErr := base64.StdEncoding.DecodeString(rawB64)
		if decErr != nil {
			m.publish(ctx, WorkerEvent{
				Type:        "message.ack",
				AccountID:   cmd.AccountID,
				WorkspaceID: cmd.WorkspaceID,
				Payload: map[string]interface{}{
					"messageId":   messageID,
					"recipientId": recipientID,
					"ok":          false,
					"error":       "Failed to decode attachment: " + decErr.Error(),
				},
			})
			return
		}
		if mediaMime == "" {
			mediaMime = "application/octet-stream"
		}
		if mediaName == "" {
			mediaName = "file"
		}
		if strings.HasPrefix(mediaMime, "image/") {
			up, upErr := entry.Client.Upload(ctx, fileBytes, whatsmeow.MediaImage)
			if upErr != nil {
				m.publish(ctx, WorkerEvent{
					Type:        "message.ack",
					AccountID:   cmd.AccountID,
					WorkspaceID: cmd.WorkspaceID,
					Payload: map[string]interface{}{
						"messageId":   messageID,
						"recipientId": recipientID,
						"ok":          false,
						"error":       upErr.Error(),
					},
				})
				return
			}
			waMsg = &waE2E.Message{
				ImageMessage: &waE2E.ImageMessage{
					Caption:       proto.String(body),
					Mimetype:      proto.String(mediaMime),
					URL:           &up.URL,
					DirectPath:    &up.DirectPath,
					MediaKey:      up.MediaKey,
					FileEncSHA256: up.FileEncSHA256,
					FileSHA256:    up.FileSHA256,
					FileLength:    &up.FileLength,
				},
			}
		} else {
			up, upErr := entry.Client.Upload(ctx, fileBytes, whatsmeow.MediaDocument)
			if upErr != nil {
				m.publish(ctx, WorkerEvent{
					Type:        "message.ack",
					AccountID:   cmd.AccountID,
					WorkspaceID: cmd.WorkspaceID,
					Payload: map[string]interface{}{
						"messageId":   messageID,
						"recipientId": recipientID,
						"ok":          false,
						"error":       upErr.Error(),
					},
				})
				return
			}
			waMsg = &waE2E.Message{
				DocumentMessage: &waE2E.DocumentMessage{
					Caption:       proto.String(body),
					FileName:      proto.String(mediaName),
					Title:         proto.String(mediaName),
					Mimetype:      proto.String(mediaMime),
					URL:           &up.URL,
					DirectPath:    &up.DirectPath,
					MediaKey:      up.MediaKey,
					FileEncSHA256: up.FileEncSHA256,
					FileSHA256:    up.FileSHA256,
					FileLength:    &up.FileLength,
				},
			}
		}
	} else {
		waMsg = &waE2E.Message{
			Conversation: proto.String(body),
		}
	}

	simulateTyping, _ := cmd.Payload["simulateTyping"].(bool)
	typingStyle, _ := cmd.Payload["typingStyle"].(string)
	if simulateTyping {
		var durMs int
		if typingStyle == "quick" {
			durMs = 800 + rand.Intn(650)
		} else {
			chars := len([]rune(body))
			durMs = (chars*75 + 1300 + rand.Intn(1200))
			if durMs < 2200 {
				durMs = 2200
			}
			if durMs > 6800 {
				durMs = 6800
			}
		}
		_ = entry.Client.SendPresence(ctx, types.PresenceAvailable)
		deadline := time.Now().Add(time.Duration(durMs) * time.Millisecond)
		for time.Now().Before(deadline) {
			_ = entry.Client.SendChatPresence(ctx, targetJID, types.ChatPresenceComposing, types.ChatPresenceMediaText)
			rem := time.Until(deadline)
			if rem > 4*time.Second {
				rem = 4 * time.Second
			}
			if rem > 0 {
				time.Sleep(rem)
			}
		}
		_ = entry.Client.SendChatPresence(ctx, targetJID, types.ChatPresencePaused, types.ChatPresenceMediaText)
	}

	resp, err := entry.Client.SendMessage(ctx, targetJID, waMsg)
	if err != nil {
		m.publish(ctx, WorkerEvent{
			Type:        "message.ack",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload: map[string]interface{}{
				"messageId":   messageID,
				"recipientId": recipientID,
				"ok":          false,
				"error":       err.Error(),
			},
		})
		return
	}

	m.publish(ctx, WorkerEvent{
		Type:        "message.ack",
		AccountID:   cmd.AccountID,
		WorkspaceID: cmd.WorkspaceID,
		Payload: map[string]interface{}{
			"messageId":   messageID,
			"recipientId": recipientID,
			"ok":          true,
			"externalId":  resp.ID,
		},
	})
}

func (m *Manager) getProfile(ctx context.Context, cmd WorkerCommand) {
	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() || entry.Client.Store.ID == nil {
		m.publish(ctx, WorkerEvent{
			Type:        "profile.data",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload:     map[string]interface{}{"error": "WhatsApp сессия не подключена"},
		})
		return
	}

	ownJID := entry.Client.Store.ID.ToNonAD()
	firstName := entry.Client.Store.PushName
	bio := ""
	avatarURL := ""

	if infoMap, err := entry.Client.GetUserInfo(ctx, []types.JID{ownJID}); err == nil {
		if info, exists := infoMap[ownJID]; exists {
			bio = info.Status
		}
	}
	if pic, err := entry.Client.GetProfilePictureInfo(ctx, ownJID, nil); err == nil && pic != nil {
		avatarURL = pic.URL
	}

	m.publish(ctx, WorkerEvent{
		Type:        "profile.data",
		AccountID:   cmd.AccountID,
		WorkspaceID: cmd.WorkspaceID,
		Payload: map[string]interface{}{
			"firstName": firstName,
			"lastName":  "",
			"bio":       bio,
			"avatarUrl": avatarURL,
		},
	})
}

func (m *Manager) updateProfile(ctx context.Context, cmd WorkerCommand) {
	bio, _ := cmd.Payload["bio"].(string)
	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		m.publish(ctx, WorkerEvent{
			Type:        "profile.updated",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload:     map[string]interface{}{"ok": false, "error": "WhatsApp сессия не подключена"},
		})
		return
	}

	if bio == "" {
		m.publish(ctx, WorkerEvent{
			Type:        "profile.updated",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload:     map[string]interface{}{"ok": false, "error": "Введите текст статуса (About) для WhatsApp"},
		})
		return
	}

	if err := entry.Client.SetStatusMessage(ctx, types.SetStatusInput{Text: &bio}); err != nil {
		m.publish(ctx, WorkerEvent{
			Type:        "profile.updated",
			AccountID:   cmd.AccountID,
			WorkspaceID: cmd.WorkspaceID,
			Payload:     map[string]interface{}{"ok": false, "error": err.Error()},
		})
		return
	}

	m.publish(ctx, WorkerEvent{
		Type:        "profile.updated",
		AccountID:   cmd.AccountID,
		WorkspaceID: cmd.WorkspaceID,
		Payload:     map[string]interface{}{"ok": true},
	})
}

func (m *Manager) sendTyping(ctx context.Context, cmd WorkerCommand) {
	phone, _ := cmd.Payload["phone"].(string)
	waJidStr, _ := cmd.Payload["waJid"].(string)
	durFloat, _ := cmd.Payload["durationSec"].(float64)
	durationSec := int(durFloat)
	if durationSec < 1 {
		durationSec = 4
	}
	if durationSec > 40 {
		durationSec = 40
	}

	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		return
	}

	var targetJID types.JID
	var err error
	if waJidStr != "" {
		targetJID, err = types.ParseJID(waJidStr)
	}
	if err != nil || targetJID.User == "" {
		digits := strings.TrimPrefix(phone, "+")
		targetJID = types.NewJID(digits, types.DefaultUserServer)
	}

	// Set online presence first — WhatsApp ignores ChatPresenceComposing while offline
	_ = entry.Client.SendPresence(ctx, types.PresenceAvailable)

	// Mark last incoming message as read (blue checkmarks)
	entry.LastMu.Lock()
	lastID, hasLast := entry.LastIncoming[targetJID.ToNonAD().String()]
	entry.LastMu.Unlock()
	if hasLast && lastID != "" {
		_ = entry.Client.MarkRead(ctx, []types.MessageID{lastID}, time.Now(), targetJID, targetJID)
	}

	// Send "typing..." presence every 4 seconds for durationSec
	deadline := time.Now().Add(time.Duration(durationSec) * time.Second)
	for time.Now().Before(deadline) {
		_ = entry.Client.SendChatPresence(ctx, targetJID, types.ChatPresenceComposing, types.ChatPresenceMediaText)
		rem := time.Until(deadline)
		if rem > 4*time.Second {
			rem = 4 * time.Second
		}
		if rem > 0 {
			time.Sleep(rem)
		}
	}
	_ = entry.Client.SendChatPresence(ctx, targetJID, types.ChatPresencePaused, types.ChatPresenceMediaText)
}

func unwrapMessage(msg *waE2E.Message) *waE2E.Message {
	for i := 0; i < 4 && msg != nil; i++ {
		if em := msg.GetEphemeralMessage(); em != nil && em.GetMessage() != nil {
			msg = em.GetMessage()
			continue
		}
		if vo := msg.GetViewOnceMessage(); vo != nil && vo.GetMessage() != nil {
			msg = vo.GetMessage()
			continue
		}
		if vo2 := msg.GetViewOnceMessageV2(); vo2 != nil && vo2.GetMessage() != nil {
			msg = vo2.GetMessage()
			continue
		}
		if dwc := msg.GetDocumentWithCaptionMessage(); dwc != nil && dwc.GetMessage() != nil {
			msg = dwc.GetMessage()
			continue
		}
		if ed := msg.GetEditedMessage(); ed != nil && ed.GetMessage() != nil {
			msg = ed.GetMessage()
			continue
		}
		break
	}
	return msg
}

func extractText(msg *waE2E.Message) string {
	msg = unwrapMessage(msg)
	if msg == nil {
		return ""
	}
	if c := msg.GetConversation(); c != "" {
		return c
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil {
		return ext.GetText()
	}
	if img := msg.GetImageMessage(); img != nil && img.GetCaption() != "" {
		return "[Фото] " + img.GetCaption()
	}
	if doc := msg.GetDocumentMessage(); doc != nil {
		return "[Документ] " + doc.GetFileName()
	}
	return ""
}

func (m *Manager) editMessage(ctx context.Context, cmd WorkerCommand) {
	phone, _ := cmd.Payload["phone"].(string)
	waJidStr, _ := cmd.Payload["waJid"].(string)
	externalID, _ := cmd.Payload["externalId"].(string)
	body, _ := cmd.Payload["body"].(string)
	if externalID == "" || body == "" {
		return
	}

	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		return
	}

	var jid types.JID
	if waJidStr != "" {
		if parsed, err := types.ParseJID(waJidStr); err == nil {
			jid = parsed
		}
	}
	if jid.IsEmpty() {
		digits := strings.TrimPrefix(phone, "+")
		if digits == "" {
			return
		}
		jid = types.NewJID(digits, types.DefaultUserServer)
	}

	editMsg := entry.Client.BuildEdit(jid, types.MessageID(externalID), &waE2E.Message{
		Conversation: proto.String(body),
	})
	if _, err := entry.Client.SendMessage(ctx, jid, editMsg); err != nil {
		log.Printf("[wa-worker] editMessage error for %s: %v", externalID, err)
	}
}

func (m *Manager) deleteMessage(ctx context.Context, cmd WorkerCommand) {
	phone, _ := cmd.Payload["phone"].(string)
	waJidStr, _ := cmd.Payload["waJid"].(string)
	externalID, _ := cmd.Payload["externalId"].(string)
	if externalID == "" {
		return
	}

	m.mu.RLock()
	entry, ok := m.sessions[cmd.AccountID]
	m.mu.RUnlock()
	if !ok || !entry.Client.IsConnected() {
		return
	}

	var jid types.JID
	if waJidStr != "" {
		if parsed, err := types.ParseJID(waJidStr); err == nil {
			jid = parsed
		}
	}
	if jid.IsEmpty() {
		digits := strings.TrimPrefix(phone, "+")
		if digits == "" {
			return
		}
		jid = types.NewJID(digits, types.DefaultUserServer)
	}

	revokeMsg := entry.Client.BuildRevoke(jid, types.EmptyJID, types.MessageID(externalID))
	if _, err := entry.Client.SendMessage(ctx, jid, revokeMsg); err != nil {
		log.Printf("[wa-worker] deleteMessage error for %s: %v", externalID, err)
	}
}

func main() {
	redisURL := os.Getenv("REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://localhost:6379"
	}
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "./data/sessions"
	}

	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Fatalf("[wa-worker] Invalid REDIS_URL: %v", err)
	}
	rdb := redis.NewClient(opt)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	manager := NewManager(rdb, dataDir)
	manager.restoreSavedSessions(ctx)

	pubsub := rdb.Subscribe(ctx, "worker:cmd:WHATSAPP")
	defer pubsub.Close()

	log.Println("[wa-worker] Listening on Redis channel worker:cmd:WHATSAPP")

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	msgCh := pubsub.Channel()
	for {
		select {
		case <-sigCh:
			log.Println("[wa-worker] Shutting down...")
			return
		case msg, ok := <-msgCh:
			if !ok {
				return
			}
			var cmd WorkerCommand
			if err := json.Unmarshal([]byte(msg.Payload), &cmd); err != nil {
				log.Printf("[wa-worker] Bad command JSON: %v", err)
				continue
			}
			switch cmd.Type {
			case "session.connect":
				proxyURL, _ := cmd.Payload["proxyUrl"].(string)
				go manager.connectSession(ctx, cmd.AccountID, cmd.WorkspaceID, proxyURL)
			case "session.disconnect":
				manager.disconnectSession(cmd.AccountID)
			case "contacts.check":
				go manager.checkContacts(ctx, cmd)
			case "message.send":
				go manager.sendMessage(ctx, cmd)
			case "message.edit":
				go manager.editMessage(ctx, cmd)
			case "message.delete":
				go manager.deleteMessage(ctx, cmd)
			case "profile.get":
				go manager.getProfile(ctx, cmd)
			case "profile.update":
				go manager.updateProfile(ctx, cmd)
			case "chat.typing":
				go manager.sendTyping(ctx, cmd)
			}
		}
	}
}
