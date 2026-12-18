import asyncio
import base64
import io
import json
import os
import random
from pathlib import Path
from typing import Dict, Optional
from urllib.parse import urlparse

import redis.asyncio as aioredis
import socks
from telethon import TelegramClient, events
from telethon.errors import FloodWaitError, SessionPasswordNeededError
from telethon.tl.functions.account import UpdateProfileRequest
from telethon.tl.functions.contacts import DeleteContactsRequest, ImportContactsRequest
from telethon.tl.functions.photos import UploadProfilePhotoRequest
from telethon.tl.functions.users import GetFullUserRequest
from telethon.tl.types import InputPhoneContact

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
DATA_DIR = Path(os.getenv("DATA_DIR", "./data/sessions"))
TG_API_ID = int(os.getenv("TG_API_ID", "0") or "0")
TG_API_HASH = os.getenv("TG_API_HASH", "")


def parse_proxy(proxy_url: Optional[str]):
    if not proxy_url:
        return None
    u = urlparse(proxy_url)
    scheme = (u.scheme or "").lower()
    if scheme.startswith("socks5"):
        ptype = socks.SOCKS5
    elif scheme.startswith("socks4"):
        ptype = socks.SOCKS4
    elif scheme.startswith("http"):
        ptype = socks.HTTP
    else:
        return None
    return (ptype, u.hostname, u.port or 1080, True, u.username, u.password)


class SessionState:
    def __init__(self, account_id: str, workspace_id: str, client: TelegramClient, phone: str = ""):
        self.account_id = account_id
        self.workspace_id = workspace_id
        self.client = client
        self.phone = phone
        self.phone_code_hash: Optional[str] = None
        self.seen_msg_keys: set = set()
        self.last_seen_id_by_peer: Dict[int, int] = {}
        self.baseline_msg_id: int = 0


class TelegramManager:
    def __init__(self, rdb: aioredis.Redis):
        self.rdb = rdb
        self.sessions: Dict[str, SessionState] = {}
        DATA_DIR.mkdir(parents=True, exist_ok=True)

    async def publish(self, evt_type: str, account_id: str, workspace_id: str, payload: dict):
        event = {
            "type": evt_type,
            "channel": "TELEGRAM",
            "accountId": account_id,
            "workspaceId": workspace_id,
            "payload": payload,
        }
        await self.rdb.publish("worker:events", json.dumps(event))

    def _meta_path(self, account_id: str) -> Path:
        return DATA_DIR / f"{account_id}.meta.json"

    def _save_meta(self, account_id: str, workspace_id: str, phone: str, proxy_url: Optional[str]):
        self._meta_path(account_id).write_text(
            json.dumps(
                {
                    "accountId": account_id,
                    "workspaceId": workspace_id,
                    "phone": phone,
                    "proxyUrl": proxy_url,
                }
            ),
            encoding="utf-8",
        )

    async def _emit_incoming_message(self, state: SessionState, msg, sender=None, source: str = "push"):
        try:
            msg_id = getattr(msg, "id", None)
            if not msg_id:
                return
            if getattr(msg, "out", False):
                return

            text = getattr(msg, "raw_text", None) or getattr(msg, "message", None) or ""
            has_photo = bool(getattr(msg, "photo", None))
            has_doc = bool(getattr(msg, "document", None))
            if not text and not has_photo and not has_doc:
                return

            if sender is None:
                try:
                    sender = await msg.get_sender()
                except Exception as exc:
                    print(f"[tg-worker] get_sender error: {exc}")

            if sender is not None:
                if getattr(sender, "bot", False) or getattr(sender, "is_self", False):
                    return

            sender_id = (
                getattr(sender, "id", None)
                or getattr(msg, "sender_id", None)
                or getattr(msg, "chat_id", None)
            )
            if not sender_id or int(sender_id) == 777000:
                return
            sender_id = int(sender_id)

            msg_key = (sender_id, int(msg_id))
            if msg_key in state.seen_msg_keys:
                return
            state.seen_msg_keys.add(msg_key)
            if len(state.seen_msg_keys) > 2000:
                state.seen_msg_keys = set(list(state.seen_msg_keys)[-1000:])
            state.last_seen_id_by_peer[sender_id] = max(
                state.last_seen_id_by_peer.get(sender_id, 0), int(msg_id)
            )
            state.baseline_msg_id = max(state.baseline_msg_id, int(msg_id))

            media_b64 = None
            media_mime = None
            media_name = None
            if has_photo or has_doc:
                try:
                    file_size = getattr(getattr(msg, "file", None), "size", 0) or 0
                    if file_size <= 8 * 1024 * 1024:
                        raw_bytes = await msg.download_media(file=bytes)
                        if isinstance(raw_bytes, (bytes, bytearray)) and len(raw_bytes) > 0:
                            media_b64 = base64.b64encode(raw_bytes).decode("ascii")
                            if has_photo:
                                media_mime = "image/jpeg"
                                media_name = "photo.jpg"
                            else:
                                fobj = getattr(msg, "file", None)
                                media_mime = getattr(fobj, "mime_type", None) or "application/octet-stream"
                                ext = getattr(fobj, "ext", None) or ""
                                media_name = getattr(fobj, "name", None) or f"file{ext}"
                except Exception as exc:
                    print(f"[tg-worker] Failed to download incoming media: {exc}")

            if not text and not media_b64:
                return

            phone = getattr(sender, "phone", None) if sender else None
            if phone and not phone.startswith("+"):
                phone = "+" + phone
            if not phone:
                phone = f"tg:{sender_id}"

            sender_name = ""
            if sender:
                sender_name = " ".join(
                    filter(None, [getattr(sender, "first_name", ""), getattr(sender, "last_name", "")])
                ).strip() or getattr(sender, "username", "") or ""

            payload = {
                "phone": phone,
                "senderName": sender_name or phone,
                "senderExternalId": str(sender_id),
                "externalId": str(msg_id),
                "body": text,
            }
            if media_b64:
                payload["mediaBase64"] = media_b64
                payload["mediaMime"] = media_mime
                payload["mediaName"] = media_name

            print(f"[tg-worker] Incoming msg ({source}) from {phone} (id={sender_id}, msg={msg_id}): {text[:80]}")
            await self.publish(
                "message.incoming",
                state.account_id,
                state.workspace_id,
                payload,
            )
        except Exception as exc:
            print(f"[tg-worker] _emit_incoming_message error: {exc}")

    def _attach_incoming_handler(self, state: SessionState):
        @state.client.on(events.MessageRead(inbox=False))
        async def on_message_read(event):
            try:
                if not event.is_private:
                    return
                chat_id = getattr(event, "chat_id", None)
                if chat_id:
                    await self.publish(
                        "message.status",
                        state.account_id,
                        state.workspace_id,
                        {"status": "READ", "senderExternalId": str(chat_id)},
                    )
            except Exception as exc:
                print(f"[tg-worker] on_message_read error: {exc}")

        @state.client.on(events.NewMessage(incoming=True))
        async def on_new_message(event):
            try:
                if not event.is_private:
                    return
                await self._emit_incoming_message(state, event, source="push")
            except Exception as exc:
                print(f"[tg-worker] on_new_message unhandled error: {exc}")

        # Reliable fallback poller + keepalive over rotating SOCKS5 proxies (covers main + archived folders)
        async def _poll_incoming_loop():
            seeded = False
            while state.account_id in self.sessions and self.sessions[state.account_id] is state:
                try:
                    if not state.client.is_connected():
                        try:
                            await state.client.connect()
                        except Exception as exc:
                            print(f"[tg-worker] reconnect error ({state.account_id}): {exc}")
                            await asyncio.sleep(8)
                            continue

                    all_dialogs = []
                    for folder_id, lim in ((0, 25), (1, 15)):
                        try:
                            ds = await state.client.get_dialogs(limit=lim, folder=folder_id)
                            all_dialogs.extend(ds)
                        except Exception as exc:
                            if folder_id == 0:
                                print(f"[tg-worker] get_dialogs error ({state.account_id}): {exc}")

                    if not seeded:
                        for d in all_dialogs:
                            if not d.is_user:
                                continue
                            entity = d.entity
                            last_msg = d.message
                            if entity and last_msg:
                                state.last_seen_id_by_peer[int(entity.id)] = max(
                                    state.last_seen_id_by_peer.get(int(entity.id), 0), int(last_msg.id)
                                )
                                state.baseline_msg_id = max(state.baseline_msg_id, int(last_msg.id))
                        seeded = True
                        print(
                            f"[tg-worker] Seeded incoming poller for {state.account_id} "
                            f"({len(state.last_seen_id_by_peer)} dialogs, baseline={state.baseline_msg_id})"
                        )
                    else:
                        for d in all_dialogs:
                            if not d.is_user:
                                continue
                            entity = d.entity
                            if not entity or getattr(entity, "bot", False) or getattr(entity, "is_self", False):
                                continue
                            peer_id = int(entity.id)
                            if peer_id == 777000:
                                continue
                            last_msg = d.message
                            if not last_msg:
                                continue
                            last_id = int(last_msg.id)
                            prev_id = state.last_seen_id_by_peer.get(peer_id, state.baseline_msg_id)
                            if last_id <= prev_id:
                                continue

                            if getattr(last_msg, "out", False):
                                state.last_seen_id_by_peer[peer_id] = last_id
                                state.baseline_msg_id = max(state.baseline_msg_id, last_id)
                                continue

                            try:
                                recent = await state.client.get_messages(entity, limit=5, min_id=prev_id)
                                for m in reversed(list(recent)):
                                    if not getattr(m, "out", False):
                                        await self._emit_incoming_message(state, m, sender=entity, source="poll")
                            except Exception as exc:
                                print(f"[tg-worker] poll get_messages error ({peer_id}): {exc}")
                                await self._emit_incoming_message(state, last_msg, sender=entity, source="poll")

                            state.last_seen_id_by_peer[peer_id] = max(
                                state.last_seen_id_by_peer.get(peer_id, 0), last_id
                            )
                            state.baseline_msg_id = max(state.baseline_msg_id, last_id)
                except Exception as exc:
                    print(f"[tg-worker] poll loop error ({state.account_id}): {exc}")
                await asyncio.sleep(6)

        asyncio.create_task(_poll_incoming_loop())

    async def restore_saved_sessions(self):
        if not TG_API_ID or not TG_API_HASH:
            print("[tg-worker] TG_API_ID / TG_API_HASH not set, skipping restore")
            return
        tasks = []
        for meta_file in DATA_DIR.glob("*.meta.json"):
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                tasks.append(
                    asyncio.create_task(
                        self.connect_session(
                            meta["accountId"],
                            meta["workspaceId"],
                            meta.get("phone", ""),
                            meta.get("proxyUrl"),
                            restore_only=True,
                        )
                    )
                )
            except Exception as exc:
                print(f"[tg-worker] Restore error for {meta_file.name}: {exc}")
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def connect_session(
        self,
        account_id: str,
        workspace_id: str,
        phone: str,
        proxy_url: Optional[str] = None,
        restore_only: bool = False,
    ):
        if not TG_API_ID or not TG_API_HASH:
            await self.publish(
                "session.status",
                account_id,
                workspace_id,
                {"status": "ERROR", "error": "Задайте TG_API_ID и TG_API_HASH в переменных окружения Coolify"},
            )
            return

        await self.disconnect_session(account_id)

        session_path = str(DATA_DIR / account_id)
        proxy = parse_proxy(proxy_url)
        client = TelegramClient(session_path, TG_API_ID, TG_API_HASH, proxy=proxy)
        state = SessionState(account_id, workspace_id, client, phone=phone)
        self.sessions[account_id] = state

        try:
            await client.connect()
            self._save_meta(account_id, workspace_id, phone, proxy_url)

            if await client.is_user_authorized():
                me = await client.get_me()
                self._attach_incoming_handler(state)
                my_phone = f"+{me.phone}" if me.phone else phone
                print(f"[tg-worker] Connected session {account_id} ({my_phone})")
                await self.publish(
                    "session.status",
                    account_id,
                    workspace_id,
                    {"status": "CONNECTED", "phone": my_phone},
                )
                return

            if restore_only:
                await self.publish(
                    "session.status",
                    account_id,
                    workspace_id,
                    {"status": "DISCONNECTED"},
                )
                return

            if not phone:
                # Login via QR code (Telegram -> Settings -> Devices -> Link Desktop Device)
                qr_login = await client.qr_login()
                for _attempt in range(3):
                    await self.publish(
                        "session.qr",
                        account_id,
                        workspace_id,
                        {"qr": qr_login.url},
                    )
                    try:
                        await qr_login.wait(timeout=45)
                        me = await client.get_me()
                        self._attach_incoming_handler(state)
                        my_phone = f"+{me.phone}" if me and me.phone else ""
                        state.phone = my_phone
                        self._save_meta(account_id, workspace_id, my_phone, proxy_url)
                        await self.publish(
                            "session.status",
                            account_id,
                            workspace_id,
                            {"status": "CONNECTED", "phone": my_phone},
                        )
                        return
                    except SessionPasswordNeededError:
                        await self.publish(
                            "session.status",
                            account_id,
                            workspace_id,
                            {"status": "PASSWORD_REQUIRED"},
                        )
                        return
                    except asyncio.TimeoutError:
                        await qr_login.recreate()
                await self.publish(
                    "session.status",
                    account_id,
                    workspace_id,
                    {"status": "DISCONNECTED", "error": "Время действия QR-кода истекло. Нажмите «Подключить» снова."},
                )
                return

            sent = await client.send_code_request(phone)
            state.phone_code_hash = sent.phone_code_hash
            await self.publish(
                "session.status",
                account_id,
                workspace_id,
                {"status": "CODE_REQUIRED", "phone": phone},
            )
        except Exception as exc:
            print(f"[tg-worker] connect_session error ({account_id}): {exc}")
            await self.publish(
                "session.status",
                account_id,
                workspace_id,
                {"status": "ERROR", "error": str(exc)},
            )

    async def submit_code(self, account_id: str, code: str):
        state = self.sessions.get(account_id)
        if not state:
            return
        try:
            await state.client.sign_in(
                phone=state.phone,
                code=code,
                phone_code_hash=state.phone_code_hash,
            )
            me = await state.client.get_me()
            self._attach_incoming_handler(state)
            my_phone = f"+{me.phone}" if me.phone else state.phone
            await self.publish(
                "session.status",
                state.account_id,
                state.workspace_id,
                {"status": "CONNECTED", "phone": my_phone},
            )
        except SessionPasswordNeededError:
            await self.publish(
                "session.status",
                state.account_id,
                state.workspace_id,
                {"status": "PASSWORD_REQUIRED"},
            )
        except Exception as exc:
            await self.publish(
                "session.status",
                state.account_id,
                state.workspace_id,
                {"status": "ERROR", "error": str(exc)},
            )

    async def submit_password(self, account_id: str, password: str):
        state = self.sessions.get(account_id)
        if not state:
            return
        try:
            await state.client.sign_in(password=password)
            me = await state.client.get_me()
            self._attach_incoming_handler(state)
            my_phone = f"+{me.phone}" if me.phone else state.phone
            await self.publish(
                "session.status",
                state.account_id,
                state.workspace_id,
                {"status": "CONNECTED", "phone": my_phone},
            )
        except Exception as exc:
            await self.publish(
                "session.status",
                state.account_id,
                state.workspace_id,
                {"status": "ERROR", "error": str(exc)},
            )

    async def disconnect_session(self, account_id: str):
        state = self.sessions.pop(account_id, None)
        if state:
            try:
                await state.client.disconnect()
            except Exception:
                pass

    async def check_contacts(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload") or {}
        phones = payload.get("phones", [])
        contact_names = payload.get("contactNames") or {}
        cleanup_contacts = bool(payload.get("cleanupContacts", False))
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            return

        # Small batches + human-like pause to respect Telegram ImportContacts anti-fraud limits
        batch_size = 15
        for i in range(0, len(phones), batch_size):
            if not state.client.is_connected():
                break
            batch = phones[i : i + batch_size]
            input_contacts = [
                InputPhoneContact(
                    client_id=random.randint(1, 2**31 - 1),
                    phone=p,
                    first_name=(str(contact_names.get(p) or "").strip() or "Гость")[:40],
                    last_name="",
                )
                for p in batch
            ]
            try:
                res = await state.client(ImportContactsRequest(input_contacts))
                found_by_phone = {}
                users_to_delete = []
                for u in res.users:
                    if u.phone:
                        normalized = "+" + u.phone.lstrip("+")
                        found_by_phone[normalized] = u
                        users_to_delete.append(u)

                results = []
                for p in batch:
                    u = found_by_phone.get(p)
                    if u:
                        results.append(
                            {
                                "phone": p,
                                "exists": True,
                                "externalId": str(u.id),
                                "username": u.username or "",
                            }
                        )
                    else:
                        results.append({"phone": p, "exists": False})

                await self.publish("contacts.check_result", account_id, workspace_id, {"results": results})

                # Keep contacts in address book by default so outgoing messages look natural (reduces PEER_FLOOD)
                if cleanup_contacts and users_to_delete:
                    try:
                        await state.client(DeleteContactsRequest(id=users_to_delete))
                    except Exception:
                        pass

                if i + batch_size < len(phones):
                    await asyncio.sleep(random.uniform(18.0, 30.0))
            except FloodWaitError as fw:
                print(f"[tg-worker] FloodWait {fw.seconds}s on check_contacts")
                if fw.seconds > 120:
                    print("[tg-worker] Stopping check_contacts early due to long FloodWait")
                    break
                await asyncio.sleep(fw.seconds + random.uniform(3.0, 8.0))
            except Exception as exc:
                print(f"[tg-worker] check_contacts error: {exc}")
                await asyncio.sleep(random.uniform(15.0, 25.0))

    async def send_message(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload", {})
        message_id = payload.get("messageId")
        recipient_id = payload.get("recipientId")
        phone = payload.get("phone", "")
        tg_user_id = payload.get("tgUserId")
        body = payload.get("body", "")
        contact_name = (str(payload.get("contactName") or "").strip() or "Гость")[:40]
        simulate_typing = bool(payload.get("simulateTyping"))
        typing_style = str(payload.get("typingStyle") or "campaign")

        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            await self.publish(
                "message.ack",
                account_id,
                workspace_id,
                {
                    "messageId": message_id,
                    "recipientId": recipient_id,
                    "ok": False,
                    "error": "Telegram session is not connected",
                },
            )
            return

        try:
            target = None
            if tg_user_id:
                try:
                    target = await state.client.get_input_entity(int(tg_user_id))
                except Exception:
                    target = None

            if target is None and phone:
                res = await state.client(
                    ImportContactsRequest(
                        [
                            InputPhoneContact(
                                client_id=random.randint(1, 2**31 - 1),
                                phone=phone,
                                first_name=contact_name,
                                last_name="",
                            )
                        ]
                    )
                )
                if not res.users:
                    raise ValueError("Пользователь с таким номером не найден в Telegram (или скрыт настройками приватности)")
                target = res.users[0]
                await asyncio.sleep(random.uniform(0.7, 1.5))

            if simulate_typing and target is not None:
                if typing_style == "quick":
                    dur = random.uniform(0.8, 1.4)
                else:
                    chars = len(body or "")
                    dur = max(2.2, min(7.5, chars / random.uniform(11.0, 15.0) + random.uniform(1.2, 2.4)))
                try:
                    async with state.client.action(target, "typing"):
                        await asyncio.sleep(dur)
                except Exception:
                    await asyncio.sleep(min(dur, 2.0))

            media_b64 = payload.get("mediaBase64")
            media_name = payload.get("mediaName") or "file"
            if media_b64:
                raw_b64 = media_b64.split(",", 1)[-1]
                buf = io.BytesIO(base64.b64decode(raw_b64))
                buf.name = media_name
                sent = await state.client.send_file(target, buf, caption=body or None)
            else:
                sent = await state.client.send_message(target, body)
            await self.publish(
                "message.ack",
                account_id,
                workspace_id,
                {
                    "messageId": message_id,
                    "recipientId": recipient_id,
                    "ok": True,
                    "externalId": str(sent.id),
                },
            )
        except Exception as exc:
            await self.publish(
                "message.ack",
                account_id,
                workspace_id,
                {
                    "messageId": message_id,
                    "recipientId": recipient_id,
                    "ok": False,
                    "error": str(exc),
                },
            )


    async def get_profile(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            await self.publish(
                "profile.data",
                account_id,
                workspace_id,
                {"error": "Telegram сессия не подключена"},
            )
            return

        try:
            me = await state.client.get_me()
            bio = ""
            try:
                full = await state.client(GetFullUserRequest(me))
                bio = getattr(getattr(full, "full_user", None), "about", None) or ""
            except Exception:
                pass

            avatar_url = ""
            try:
                raw_photo = await state.client.download_profile_photo(me, file=bytes)
                if raw_photo:
                    avatar_url = "data:image/jpeg;base64," + base64.b64encode(raw_photo).decode("ascii")
            except Exception:
                pass

            await self.publish(
                "profile.data",
                account_id,
                workspace_id,
                {
                    "firstName": getattr(me, "first_name", "") or "",
                    "lastName": getattr(me, "last_name", "") or "",
                    "bio": bio,
                    "username": getattr(me, "username", "") or "",
                    "avatarUrl": avatar_url,
                },
            )
        except Exception as exc:
            await self.publish(
                "profile.data",
                account_id,
                workspace_id,
                {"error": str(exc)},
            )

    async def update_profile(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload") or {}
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            await self.publish(
                "profile.updated",
                account_id,
                workspace_id,
                {"ok": False, "error": "Telegram сессия не подключена"},
            )
            return

        try:
            first_name = payload.get("firstName")
            last_name = payload.get("lastName")
            bio = payload.get("bio")
            avatar_b64 = payload.get("avatarBase64")

            kwargs = {}
            if first_name is not None and str(first_name).strip():
                kwargs["first_name"] = str(first_name).strip()
            if last_name is not None:
                kwargs["last_name"] = str(last_name).strip()
            if bio is not None:
                kwargs["about"] = str(bio).strip()

            if kwargs:
                await state.client(UpdateProfileRequest(**kwargs))

            if avatar_b64:
                raw_b64 = avatar_b64.split(",", 1)[-1]
                img_bytes = base64.b64decode(raw_b64)
                buf = io.BytesIO(img_bytes)
                buf.name = "avatar.jpg"
                uploaded = await state.client.upload_file(buf)
                await state.client(UploadProfilePhotoRequest(file=uploaded))

            await self.publish("profile.updated", account_id, workspace_id, {"ok": True})
        except Exception as exc:
            await self.publish(
                "profile.updated",
                account_id,
                workspace_id,
                {"ok": False, "error": str(exc)},
            )


    async def sync_chats(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        limit = int((cmd.get("payload") or {}).get("limit", 25))
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            return

        chats_out = []
        try:
            dialogs = await state.client.get_dialogs(limit=limit)
            for d in dialogs:
                if not d.is_user:
                    continue
                entity = d.entity
                if getattr(entity, "bot", False) or getattr(entity, "is_self", False):
                    continue
                phone = getattr(entity, "phone", None)
                if phone and not phone.startswith("+"):
                    phone = "+" + phone
                if not phone:
                    phone = f"tg:{entity.id}"
                name = " ".join(
                    filter(None, [getattr(entity, "first_name", ""), getattr(entity, "last_name", "")])
                ).strip() or getattr(entity, "username", "") or phone
                last_msg = d.message
                text = (getattr(last_msg, "raw_text", None) or "").strip() if last_msg else ""
                direction = "OUTGOING" if (last_msg and getattr(last_msg, "out", False)) else "INCOMING"
                dt = getattr(last_msg, "date", None)
                chats_out.append(
                    {
                        "phone": phone,
                        "senderName": name,
                        "senderExternalId": str(entity.id),
                        "lastMessage": text or "[Медиа]",
                        "lastMessageAt": dt.isoformat() if dt else None,
                        "direction": direction,
                    }
                )
            await self.publish("chats.synced", account_id, workspace_id, {"chats": chats_out})
        except Exception as exc:
            print(f"[tg-worker] sync_chats error: {exc}")


    async def send_typing(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload") or {}
        phone = payload.get("phone", "")
        tg_user_id = payload.get("tgUserId")
        duration_sec = max(1, min(40, int(payload.get("durationSec") or 4)))

        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            return

        try:
            target = None
            if tg_user_id:
                try:
                    target = await state.client.get_input_entity(int(tg_user_id))
                except Exception:
                    target = None
            if target is None and phone:
                try:
                    target = await state.client.get_input_entity(phone)
                except Exception:
                    target = None
            if target is None:
                return

            # Mark incoming messages as read (double checkmarks)
            try:
                await state.client.send_read_acknowledge(target)
            except Exception:
                pass

            # Hold realistic "typing..." status for duration_sec
            async with state.client.action(target, "typing"):
                await asyncio.sleep(duration_sec)
        except Exception as exc:
            print(f"[tg-worker] send_typing error: {exc}")

    async def edit_message(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload", {})
        external_id = payload.get("externalId")
        tg_user_id = payload.get("tgUserId")
        phone = payload.get("phone", "")
        body = str(payload.get("body") or "").strip()
        if not external_id or not body:
            return
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            return
        try:
            target = None
            if tg_user_id:
                try:
                    target = await state.client.get_input_entity(int(tg_user_id))
                except Exception:
                    target = None
            if target is None and phone:
                try:
                    target = await state.client.get_input_entity(phone)
                except Exception:
                    target = None
            if target is None:
                return
            await state.client.edit_message(target, int(external_id), body)
        except Exception as exc:
            print(f"[tg-worker] edit_message error: {exc}")

    async def delete_message(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload", {})
        external_id = payload.get("externalId")
        tg_user_id = payload.get("tgUserId")
        phone = payload.get("phone", "")
        if not external_id:
            return
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected():
            return
        try:
            target = None
            if tg_user_id:
                try:
                    target = await state.client.get_input_entity(int(tg_user_id))
                except Exception:
                    target = None
            if target is None and phone:
                try:
                    target = await state.client.get_input_entity(phone)
                except Exception:
                    target = None
            if target is None:
                return
            await state.client.delete_messages(target, [int(external_id)], revoke=True)
        except Exception as exc:
            print(f"[tg-worker] delete_message error: {exc}")


async def main():
    rdb = aioredis.from_url(REDIS_URL, decode_responses=True)
    manager = TelegramManager(rdb)
    await manager.restore_saved_sessions()

    pubsub = rdb.pubsub()
    await pubsub.subscribe("worker:cmd:TELEGRAM")
    print("[tg-worker] Listening on Redis channel worker:cmd:TELEGRAM")

    async for message in pubsub.listen():
        if message["type"] != "message":
            continue
        try:
            cmd = json.loads(message["data"])
            cmd_type = cmd.get("type")
            account_id = cmd.get("accountId")
            workspace_id = cmd.get("workspaceId")
            payload = cmd.get("payload") or {}

            if cmd_type == "session.connect":
                asyncio.create_task(
                    manager.connect_session(
                        account_id,
                        workspace_id,
                        payload.get("phone") or "",
                        payload.get("proxyUrl"),
                    )
                )
            elif cmd_type == "session.submit_code":
                asyncio.create_task(manager.submit_code(account_id, payload.get("code", "")))
            elif cmd_type == "session.submit_password":
                asyncio.create_task(manager.submit_password(account_id, payload.get("password", "")))
            elif cmd_type == "session.disconnect":
                asyncio.create_task(manager.disconnect_session(account_id))
            elif cmd_type == "contacts.check":
                asyncio.create_task(manager.check_contacts(cmd))
            elif cmd_type == "message.send":
                asyncio.create_task(manager.send_message(cmd))
            elif cmd_type == "message.edit":
                asyncio.create_task(manager.edit_message(cmd))
            elif cmd_type == "message.delete":
                asyncio.create_task(manager.delete_message(cmd))
            elif cmd_type == "profile.get":
                asyncio.create_task(manager.get_profile(cmd))
            elif cmd_type == "profile.update":
                asyncio.create_task(manager.update_profile(cmd))
            elif cmd_type == "chats.sync":
                asyncio.create_task(manager.sync_chats(cmd))
            elif cmd_type == "chat.typing":
                asyncio.create_task(manager.send_typing(cmd))
        except Exception as exc:
            print(f"[tg-worker] Command handling error: {exc}")


if __name__ == "__main__":
    asyncio.run(main())
