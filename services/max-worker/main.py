import asyncio
import base64
import json
import os
import random
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Optional, Set

import redis.asyncio as aioredis
from pymax import ExtraConfig, File, Message, Photo, QrAuthFlow, WebClient

try:
    from pymax.types.domain import ContactInfo
except Exception:
    ContactInfo = None

try:
    from pymax.protocol import Opcode

    OPCODE_PING = int(Opcode.PING)
    OPCODE_MSG_TYPING = int(Opcode.MSG_TYPING)
except Exception:
    OPCODE_PING = 1
    OPCODE_MSG_TYPING = 65


def patch_pymax_models():
    """MAX server sometimes omits 'intent' in CALLBACK inline keyboard buttons."""
    try:
        from pymax.types.domain.attachments.keyboards import inline as kb
        from pymax.types.domain.attachments import InlineKeyboardAttachment
        from pymax.types.domain.message import Message as PymaxMessage
        from pymax.types.domain.chat import Chat as PymaxChat
        from pymax.types.domain.login import LoginResponse

        for name in dir(kb):
            cls = getattr(kb, name)
            if isinstance(cls, type) and hasattr(cls, "model_fields") and "intent" in cls.model_fields:
                f = cls.model_fields["intent"]
                f.annotation = Optional[f.annotation]
                f.default = None
                cls.model_rebuild(force=True)

        for model in (kb.InlineKeyboard, InlineKeyboardAttachment, PymaxMessage, PymaxChat, LoginResponse):
            model.model_rebuild(force=True)
        print("[max-worker] Patched PyMax inline keyboard button models")
    except Exception as exc:
        print(f"[max-worker] Warning: failed to patch PyMax models: {exc}")


patch_pymax_models()

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
DATA_DIR = Path(os.getenv("DATA_DIR", "./data/sessions"))


class RedisQrHandler:
    def __init__(self, manager: "MaxManager", account_id: str, workspace_id: str):
        self.manager = manager
        self.account_id = account_id
        self.workspace_id = workspace_id

    async def show_qr(self, qr_url: str) -> None:
        await self.manager.publish(
            "session.qr",
            self.account_id,
            self.workspace_id,
            {"qr": qr_url},
        )


class RedisPasswordProvider:
    def __init__(self, manager: "MaxManager", account_id: str, workspace_id: str):
        self.manager = manager
        self.account_id = account_id
        self.workspace_id = workspace_id

    async def get_password(self, hint: Optional[str] = None) -> str:
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[str] = loop.create_future()
        self.manager.password_futures[self.account_id] = fut
        await self.manager.publish(
            "session.status",
            self.account_id,
            self.workspace_id,
            {"status": "PASSWORD_REQUIRED"},
        )
        try:
            return await asyncio.wait_for(fut, timeout=180)
        finally:
            self.manager.password_futures.pop(self.account_id, None)


class SessionState:
    def __init__(
        self,
        account_id: str,
        workspace_id: str,
        client: WebClient,
        task: Optional[asyncio.Task] = None,
    ):
        self.account_id = account_id
        self.workspace_id = workspace_id
        self.client = client
        self.task = task
        self.my_id: Optional[int] = None
        self.last_incoming: Dict[str, tuple[int, str]] = {}
        self.phone_to_user_id: Dict[str, int] = {}
        self.added_contacts: Set[int] = set()
        self.typing_tasks: Dict[int, asyncio.Task] = {}
        self.typing_payload_mode: str = "with_type"
        self.last_online_ping: float = 0.0


def extract_user_name(user) -> str:
    names = getattr(user, "names", None) or []
    if names:
        first = names[0]
        full = getattr(first, "name", None) or " ".join(
            filter(None, [getattr(first, "first_name", ""), getattr(first, "last_name", "")])
        )
        if full:
            return str(full).strip()
    return ""


def normalize_max_phone(raw) -> str:
    if raw is None:
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    return s if s.startswith("+") else f"+{s}"


class MaxManager:
    def __init__(self, rdb: aioredis.Redis):
        self.rdb = rdb
        self.sessions: Dict[str, SessionState] = {}
        self.password_futures: Dict[str, asyncio.Future[str]] = {}
        DATA_DIR.mkdir(parents=True, exist_ok=True)

    async def publish(self, evt_type: str, account_id: str, workspace_id: str, payload: dict):
        event = {
            "type": evt_type,
            "channel": "MAX",
            "accountId": account_id,
            "workspaceId": workspace_id,
            "payload": payload,
        }
        await self.rdb.publish("worker:events", json.dumps(event))

    def _meta_path(self, account_id: str) -> Path:
        return DATA_DIR / f"{account_id}.meta.json"

    def _save_meta(self, account_id: str, workspace_id: str, proxy_url: Optional[str]):
        self._meta_path(account_id).write_text(
            json.dumps(
                {
                    "accountId": account_id,
                    "workspaceId": workspace_id,
                    "proxyUrl": proxy_url,
                }
            ),
            encoding="utf-8",
        )

    async def restore_saved_sessions(self):
        for meta_file in DATA_DIR.glob("*.meta.json"):
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                db_file = DATA_DIR / f"{meta['accountId']}.db"
                if not db_file.exists():
                    continue
                asyncio.create_task(
                    self.connect_session(
                        meta["accountId"],
                        meta["workspaceId"],
                        meta.get("proxyUrl"),
                    )
                )
            except Exception as exc:
                print(f"[max-worker] Restore error for {meta_file.name}: {exc}")

    async def connect_session(
        self,
        account_id: str,
        workspace_id: str,
        proxy_url: Optional[str] = None,
    ):
        await self.disconnect_session(account_id)

        flow = QrAuthFlow(
            qr_provider=RedisQrHandler(self, account_id, workspace_id),
            password_provider=RedisPasswordProvider(self, account_id, workspace_id),
        )
        extra = ExtraConfig(proxy=proxy_url) if proxy_url else None
        client = WebClient(
            session_name=f"{account_id}.db",
            work_dir=str(DATA_DIR),
            extra_config=extra,
            auth_flow=flow,
        )
        state = SessionState(account_id, workspace_id, client)
        self.sessions[account_id] = state
        self._save_meta(account_id, workspace_id, proxy_url)

        @client.on_start()
        async def on_start(_c: WebClient = client):
            my_phone = ""
            me = getattr(client, "me", None)
            contact = getattr(me, "contact", None) if me else None
            if contact:
                state.my_id = getattr(contact, "id", None)
                my_phone = normalize_max_phone(getattr(contact, "phone", None))
            await self.publish(
                "session.status",
                account_id,
                workspace_id,
                {"status": "CONNECTED", "phone": my_phone},
            )

        @client.on_message()
        async def on_message(message: Message, _c: WebClient = client):
            text = (message.text or "").strip()
            attaches = getattr(message, "attaches", None) or []
            if not text and not attaches:
                return
            sender_id = message.sender
            if sender_id is None or (state.my_id is not None and sender_id == state.my_id):
                return
            # Skip group chats (usually negative chat_id in MAX)
            if message.chat_id is not None and message.chat_id < 0:
                return

            if message.chat_id is not None and message.id:
                state.last_incoming[str(sender_id)] = (int(message.chat_id), str(message.id))

            media_b64 = None
            media_mime = None
            media_name = None
            for att in attaches:
                url = getattr(att, "base_url", None) or getattr(att, "url", None)
                if url and isinstance(url, str) and url.startswith("http"):
                    try:
                        import urllib.request

                        def _fetch(u: str) -> bytes:
                            with urllib.request.urlopen(u, timeout=12) as resp:
                                return resp.read(8 * 1024 * 1024 + 1)

                        raw = await asyncio.to_thread(_fetch, url)
                        if raw and len(raw) <= 8 * 1024 * 1024:
                            media_b64 = base64.b64encode(raw).decode("ascii")
                            media_mime = "image/jpeg"
                            media_name = "photo.jpg"
                            break
                    except Exception as exc:
                        print(f"[max-worker] Failed to download incoming attachment: {exc}")

            if not text and not media_b64:
                return

            phone = f"max:{sender_id}"
            sender_name = ""
            try:
                user = await client.get_user(sender_id)
                if user:
                    u_phone = normalize_max_phone(getattr(user, "phone", None))
                    if u_phone:
                        phone = u_phone
                    sender_name = extract_user_name(user)
            except Exception:
                pass

            payload = {
                "phone": phone,
                "senderName": sender_name or phone,
                "senderExternalId": str(sender_id),
                "externalId": str(message.id or ""),
                "body": text,
            }
            if media_b64:
                payload["mediaBase64"] = media_b64
                payload["mediaMime"] = media_mime
                payload["mediaName"] = media_name

            await self.publish(
                "message.incoming",
                account_id,
                workspace_id,
                payload,
            )

        @client.on_message_read()
        async def on_message_read(evt, _c: WebClient = client):
            try:
                cid = getattr(evt, "chat_id", None)
                uid = getattr(evt, "user_id", None)
                if uid is not None and (state.my_id is None or int(uid) != int(state.my_id)):
                    await self.publish(
                        "message.status",
                        account_id,
                        workspace_id,
                        {"status": "READ", "senderExternalId": str(uid)},
                    )
                elif cid is not None and state.my_id is not None and int(cid) > 0:
                    peer_id = int(cid) ^ int(state.my_id)
                    await self.publish(
                        "message.status",
                        account_id,
                        workspace_id,
                        {"status": "READ", "senderExternalId": str(peer_id)},
                    )
            except Exception as exc:
                print(f"[max-worker] on_message_read error: {exc}")

        async def runner():
            try:
                await client.start()
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                print(f"[max-worker] Session {account_id} error: {exc}")
                await self.publish(
                    "session.status",
                    account_id,
                    workspace_id,
                    {"status": "ERROR", "error": str(exc)},
                )

        state.task = asyncio.create_task(runner())

    async def submit_password(self, account_id: str, password: str):
        fut = self.password_futures.get(account_id)
        if fut and not fut.done():
            fut.set_result(password)

    async def disconnect_session(self, account_id: str):
        state = self.sessions.pop(account_id, None)
        if state:
            for t in list(state.typing_tasks.values()):
                if not t.done():
                    t.cancel()
            state.typing_tasks.clear()
            try:
                await state.client.stop()
            except Exception:
                pass
            try:
                await state.client.close()
            except Exception:
                pass
            if state.task and not state.task.done():
                state.task.cancel()

    async def check_contacts(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload") or {}
        phones = payload.get("phones", [])
        contact_names = payload.get("contactNames") or {}
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            print(f"[max-worker] check_contacts skipped: account {account_id} not connected")
            return

        def norm10(val: object) -> str:
            digits = re.sub(r"\D", "", str(val or ""))
            return digits[-10:] if len(digits) >= 10 else digits

        # Preferred anti-fraud path: batch phonebook sync (Opcode.SYNC / import_contacts)
        if ContactInfo is not None and hasattr(state.client, "import_contacts"):
            batch_size = 15
            consecutive_errors = 0
            for start_idx in range(0, len(phones), batch_size):
                if not state.client.is_connected:
                    print(f"[max-worker] check_contacts stopped early at {start_idx}/{len(phones)}: disconnected")
                    break

                batch = phones[start_idx : start_idx + batch_size]
                infos = [
                    ContactInfo(
                        phone=p,
                        first_name=(str(contact_names.get(p) or "").strip() or "Гость")[:40],
                    )
                    for p in batch
                ]

                attempts = 0
                stop_all = False
                while attempts < 3:
                    attempts += 1
                    try:
                        users = await state.client.import_contacts(infos)
                        consecutive_errors = 0
                        found_by_10: Dict[str, object] = {}
                        for u in users or []:
                            u_phone = getattr(u, "phone", None)
                            u_id = getattr(u, "id", None)
                            if u_id:
                                state.added_contacts.add(int(u_id))
                            if u_phone and u_id:
                                k10 = norm10(u_phone)
                                if k10:
                                    found_by_10[k10] = u
                                    state.phone_to_user_id[normalize_max_phone(u_phone)] = int(u_id)

                        results = []
                        for p in batch:
                            u = found_by_10.get(norm10(p))
                            if u and getattr(u, "id", None):
                                results.append(
                                    {
                                        "phone": p,
                                        "exists": True,
                                        "externalId": str(u.id),
                                    }
                                )
                            else:
                                results.append({"phone": p, "exists": False})

                        await self.publish(
                            "contacts.check_result",
                            account_id,
                            workspace_id,
                            {"results": results},
                        )
                        break
                    except Exception as exc:
                        consecutive_errors += 1
                        print(
                            f"[max-worker] import_contacts batch error at {start_idx} "
                            f"(attempt {attempts}, consecutive={consecutive_errors}): {exc}"
                        )
                        if consecutive_errors >= 3:
                            print(
                                f"[max-worker] Stopping check_contacts at {start_idx}/{len(phones)} "
                                f"due to repeated errors (remaining phones left untouched)"
                            )
                            stop_all = True
                            break
                        backoff = 35 * (2 ** (consecutive_errors - 1))
                        await asyncio.sleep(backoff)

                if stop_all:
                    break

                if start_idx + batch_size < len(phones):
                    pause = random.uniform(22.0, 38.0)
                    print(f"[max-worker] Synced batch of {len(batch)} contacts, cooling down {pause:.1f}s...")
                    await asyncio.sleep(pause)
            return

        # Fallback if ContactInfo is unavailable
        results = []
        consecutive_errors = 0
        for idx, p in enumerate(phones):
            if not state.client.is_connected:
                break
            try:
                user = await state.client.search_by_phone(p)
                consecutive_errors = 0
                if user and getattr(user, "id", None):
                    results.append({"phone": p, "exists": True, "externalId": str(user.id)})
                else:
                    results.append({"phone": p, "exists": False})
            except Exception as exc:
                err_str = str(exc).lower()
                if "not found" in err_str or "not_found" in err_str or "invalid" in err_str:
                    results.append({"phone": p, "exists": False})
                else:
                    consecutive_errors += 1
                    if consecutive_errors >= 3:
                        break
                    await asyncio.sleep(40)
            if len(results) >= 5:
                await self.publish("contacts.check_result", account_id, workspace_id, {"results": results})
                results = []
            if idx < len(phones) - 1:
                await asyncio.sleep(random.uniform(5.0, 9.0))
        if results:
            await self.publish("contacts.check_result", account_id, workspace_id, {"results": results})

    def _get_my_id(self, state: SessionState) -> Optional[int]:
        my_id = state.my_id
        if my_id is None:
            me = getattr(state.client, "me", None)
            contact = getattr(me, "contact", None) if me else None
            my_id = getattr(contact, "id", None) if contact else None
            state.my_id = my_id
        return my_id

    async def _resolve_target_chat(
        self,
        state: SessionState,
        max_user_id: Optional[str],
        phone: str,
    ) -> tuple[Optional[int], Optional[int]]:
        target_user_id: Optional[int] = None
        if max_user_id:
            try:
                target_user_id = int(str(max_user_id).strip())
            except Exception:
                target_user_id = None

        norm_phone = normalize_max_phone(phone) if phone else ""
        if target_user_id is None and norm_phone and norm_phone in state.phone_to_user_id:
            target_user_id = state.phone_to_user_id[norm_phone]

        if target_user_id is None and phone:
            user = await state.client.search_by_phone(phone)
            if user and getattr(user, "id", None):
                target_user_id = int(user.id)
                if norm_phone:
                    state.phone_to_user_id[norm_phone] = target_user_id

        if target_user_id is None:
            return None, None

        if norm_phone:
            state.phone_to_user_id[norm_phone] = target_user_id

        # Prefer known chat_id from incoming messages if available
        cached = state.last_incoming.get(str(target_user_id))
        if cached:
            return target_user_id, int(cached[0])

        my_id = self._get_my_id(state)
        if my_id is None:
            return target_user_id, None

        chat_id = state.client.get_chat_id(my_id, target_user_id)
        return target_user_id, int(chat_id)

    async def _ensure_online(self, state: SessionState):
        now = time.monotonic()
        if now - state.last_online_ping < 25.0:
            return
        app = getattr(state.client, "_app", None)
        if app is None:
            return
        try:
            await app.invoke(OPCODE_PING, {"interactive": True}, timeout=4.0)
            state.last_online_ping = now
        except Exception:
            pass

    async def _mark_last_read(self, state: SessionState, target_user_id: Optional[int]) -> bool:
        if target_user_id is None:
            return False
        key = str(target_user_id)
        info = state.last_incoming.get(key)
        if not info:
            return False
        chat_id, msg_id = info
        try:
            await state.client.read_message(chat_id=chat_id, message_id=int(msg_id))
            state.last_incoming.pop(key, None)
            return True
        except Exception as exc:
            try:
                await state.client.read_message(chat_id=chat_id, message_id=msg_id)
                state.last_incoming.pop(key, None)
                return True
            except Exception:
                print(f"[max-worker] read_message error: {exc}")
                return False

    async def _send_typing_pulse(
        self,
        state: SessionState,
        chat_id: int,
        typing_type: str = "TEXT",
    ) -> bool:
        app = getattr(state.client, "_app", None)
        if app is None:
            return False

        if state.typing_payload_mode == "chat_id_only":
            payloads = [{"chatId": chat_id}]
        else:
            payloads = [{"chatId": chat_id, "type": typing_type}, {"chatId": chat_id}]

        for idx, pl in enumerate(payloads):
            try:
                await app.invoke(OPCODE_MSG_TYPING, pl, timeout=4.0)
                if idx == 1:
                    state.typing_payload_mode = "chat_id_only"
                    print("[max-worker] Switched MSG_TYPING payload mode to chat_id_only")
                return True
            except Exception as exc:
                err_s = str(exc).lower()
                if idx == 0 and len(payloads) > 1 and ("payload" in err_s or "proto" in err_s or "type" in err_s or "invalid" in err_s):
                    continue
                print(f"[max-worker] MSG_TYPING error (chat_id={chat_id}): {exc}")
                return False
        return False

    def _cancel_typing(self, state: SessionState, chat_id: int):
        prev = state.typing_tasks.pop(chat_id, None)
        if prev and not prev.done():
            prev.cancel()

    async def _run_human_typing(
        self,
        state: SessionState,
        chat_id: int,
        target_user_id: Optional[int],
        duration_sec: float,
        typing_type: str = "TEXT",
        read_first: bool = True,
    ):
        try:
            if not state.client.is_connected:
                return

            await self._ensure_online(state)
            deadline = time.monotonic() + max(0.8, duration_sec)

            # Natural "open chat & read" pause before starting to type
            if read_first and target_user_id is not None and str(target_user_id) in state.last_incoming:
                if duration_sec >= 2.8:
                    await asyncio.sleep(random.uniform(0.6, 1.4))
                await self._mark_last_read(state, target_user_id)
                if time.monotonic() < deadline - 0.8:
                    await asyncio.sleep(random.uniform(0.25, 0.65))

            paused_once = False
            start_ts = time.monotonic()
            total_span = max(0.1, deadline - start_ts)

            while time.monotonic() < deadline and state.client.is_connected:
                await self._send_typing_pulse(state, chat_id, typing_type=typing_type)
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break

                # MAX typing indicator stays visible ~5-6s; refresh every 3.8-4.8s with jitter
                step = min(rem, random.uniform(3.8, 4.8))

                # For longer messages, occasionally pause briefly mid-typing like a human thinking
                elapsed_ratio = (time.monotonic() - start_ts) / total_span
                if (
                    not paused_once
                    and duration_sec >= 9.0
                    and 0.35 <= elapsed_ratio <= 0.65
                    and rem > 3.5
                    and random.random() < 0.35
                ):
                    paused_once = True
                    step = min(rem, step + random.uniform(1.4, 2.4))

                await asyncio.sleep(step)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            print(f"[max-worker] _run_human_typing error: {exc}")

    async def send_message(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload", {})
        message_id = payload.get("messageId")
        recipient_id = payload.get("recipientId")
        phone = payload.get("phone", "")
        max_user_id = payload.get("maxUserId")
        body = payload.get("body", "")
        simulate_typing = bool(payload.get("simulateTyping"))
        typing_style = str(payload.get("typingStyle") or "campaign")

        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            await self.publish(
                "message.ack",
                account_id,
                workspace_id,
                {
                    "messageId": message_id,
                    "recipientId": recipient_id,
                    "ok": False,
                    "error": "MAX session is not connected",
                },
            )
            return

        try:
            target_user_id, chat_id = await self._resolve_target_chat(state, max_user_id, phone)
            if target_user_id is None:
                raise ValueError("Пользователь с таким номером не найден в MAX")
            if chat_id is None:
                raise ValueError("Не удалось получить ID текущего аккаунта MAX")

            # Stop any background typing task for this chat before sending
            self._cancel_typing(state, chat_id)

            # Behave like a human admin: add new recipient to contacts before messaging first
            if (
                target_user_id not in state.added_contacts
                and str(target_user_id) not in state.last_incoming
                and hasattr(state.client, "add_contact")
            ):
                try:
                    await state.client.add_contact(target_user_id)
                    state.added_contacts.add(target_user_id)
                    await asyncio.sleep(random.uniform(0.7, 1.4))
                except Exception:
                    state.added_contacts.add(target_user_id)

            media_b64 = payload.get("mediaBase64")
            media_name = payload.get("mediaName") or "file"
            media_mime = payload.get("mediaMime") or ""

            if simulate_typing:
                typing_type = "TEXT"
                if media_b64:
                    typing_type = "PHOTO" if media_mime.startswith("image/") else "FILE"
                if typing_style == "quick":
                    dur = random.uniform(0.85, 1.55)
                else:
                    chars = len(body or "")
                    dur = max(2.2, min(8.0, chars / random.uniform(11.0, 15.0) + random.uniform(1.3, 2.5)))
                await self._run_human_typing(
                    state,
                    chat_id,
                    target_user_id,
                    duration_sec=dur,
                    typing_type=typing_type,
                    read_first=True,
                )
            else:
                await self._ensure_online(state)
                await self._mark_last_read(state, target_user_id)

            if media_b64:
                raw_b64 = media_b64.split(",", 1)[-1]
                raw_bytes = base64.b64decode(raw_b64)
                att = (
                    Photo(raw=raw_bytes, name=media_name)
                    if media_mime.startswith("image/")
                    else File(raw=raw_bytes, name=media_name)
                )
                sent = await state.client.send_message(
                    chat_id=chat_id, text=body or None, attachments=[att]
                )
            else:
                sent = await state.client.send_message(chat_id=chat_id, text=body)
            await self.publish(
                "message.ack",
                account_id,
                workspace_id,
                {
                    "messageId": message_id,
                    "recipientId": recipient_id,
                    "ok": True,
                    "externalId": str(getattr(sent, "id", "") or ""),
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
        if not state or not state.client.is_connected:
            await self.publish(
                "profile.data",
                account_id,
                workspace_id,
                {"error": "MAX сессия не подключена"},
            )
            return

        try:
            me = getattr(state.client, "me", None)
            contact = getattr(me, "contact", None) if me else None
            first_name = ""
            last_name = ""
            if contact:
                names = getattr(contact, "names", None) or []
                if names:
                    n0 = names[0]
                    first_name = getattr(n0, "first_name", None) or getattr(n0, "name", None) or ""
                    last_name = getattr(n0, "last_name", None) or ""
            bio = getattr(contact, "description", None) or "" if contact else ""
            avatar_url = (
                (getattr(contact, "base_url", None) or getattr(contact, "base_raw_url", None) or "")
                if contact
                else ""
            )

            await self.publish(
                "profile.data",
                account_id,
                workspace_id,
                {
                    "firstName": str(first_name),
                    "lastName": str(last_name),
                    "bio": str(bio),
                    "avatarUrl": str(avatar_url),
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
        if not state or not state.client.is_connected:
            await self.publish(
                "profile.updated",
                account_id,
                workspace_id,
                {"ok": False, "error": "MAX сессия не подключена"},
            )
            return

        try:
            first_name = (payload.get("firstName") or "").strip()
            last_name = payload.get("lastName")
            bio = payload.get("bio")
            avatar_b64 = payload.get("avatarBase64")

            if not first_name:
                me = getattr(state.client, "me", None)
                contact = getattr(me, "contact", None) if me else None
                first_name = extract_user_name(contact) if contact else ""
            if not first_name:
                raise ValueError("Укажите имя профиля для MAX")

            photo_obj = None
            if avatar_b64:
                raw_b64 = avatar_b64.split(",", 1)[-1]
                img_bytes = base64.b64decode(raw_b64)
                photo_obj = Photo(raw=img_bytes, name="avatar.jpg")

            await state.client.change_profile(
                first_name=first_name,
                last_name=(str(last_name).strip() if last_name is not None else None),
                description=(str(bio).strip() if bio is not None else None),
                photo=photo_obj,
            )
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
        if not state or not state.client.is_connected:
            return

        chats_out = []
        try:
            chat_list = list(getattr(state.client, "chats", []) or [])
            if not chat_list:
                chat_list = await state.client.fetch_chats()

            my_id = state.my_id
            for ch in chat_list[:limit]:
                cid = getattr(ch, "id", None)
                if cid is None or cid < 0:
                    continue
                last_msg = getattr(ch, "last_message", None)
                if not last_msg:
                    continue
                sender_id = getattr(last_msg, "sender", None)
                peer_id = None
                participants = getattr(ch, "participants", None) or {}
                if isinstance(participants, dict):
                    for pid in participants.keys():
                        try:
                            pid_int = int(pid)
                            if my_id is None or pid_int != my_id:
                                peer_id = pid_int
                                break
                        except Exception:
                            pass
                if peer_id is None and sender_id and (my_id is None or sender_id != my_id):
                    peer_id = sender_id
                if peer_id is None:
                    continue

                phone = f"max:{peer_id}"
                name = ""
                try:
                    user = await state.client.get_user(peer_id)
                    if user:
                        u_phone = normalize_max_phone(getattr(user, "phone", None))
                        if u_phone:
                            phone = u_phone
                        name = extract_user_name(user)
                except Exception:
                    pass

                text = (getattr(last_msg, "text", None) or "").strip()
                ts_ms = getattr(last_msg, "time", None)
                dt_iso = None
                if isinstance(ts_ms, (int, float)) and ts_ms > 0:
                    dt_iso = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).isoformat()
                direction = "OUTGOING" if (my_id is not None and sender_id == my_id) else "INCOMING"

                chats_out.append(
                    {
                        "phone": phone,
                        "senderName": name or phone,
                        "senderExternalId": str(peer_id),
                        "lastMessage": text or "[Медиа]",
                        "lastMessageAt": dt_iso,
                        "direction": direction,
                    }
                )
            await self.publish("chats.synced", account_id, workspace_id, {"chats": chats_out})
        except Exception as exc:
            print(f"[max-worker] sync_chats error: {exc}")


    async def send_typing(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload") or {}
        max_user_id = payload.get("maxUserId")
        phone = payload.get("phone", "")
        duration_sec = max(1.0, min(40.0, float(payload.get("durationSec") or 4)))
        typing_type = str(payload.get("typingType") or "TEXT")

        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            return

        try:
            target_user_id, chat_id = await self._resolve_target_chat(state, max_user_id, phone)
            if chat_id is None:
                return

            self._cancel_typing(state, chat_id)
            task = asyncio.create_task(
                self._run_human_typing(
                    state,
                    chat_id,
                    target_user_id,
                    duration_sec=duration_sec,
                    typing_type=typing_type,
                    read_first=True,
                )
            )
            state.typing_tasks[chat_id] = task
        except Exception as exc:
            print(f"[max-worker] send_typing error: {exc}")

    async def edit_message(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload", {})
        external_id = str(payload.get("externalId") or "").strip()
        max_user_id = payload.get("maxUserId")
        phone = payload.get("phone", "")
        body = str(payload.get("body") or "").strip()
        if not external_id or not body:
            return
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            return
        try:
            _, chat_id = await self._resolve_target_chat(state, max_user_id, phone)
            if chat_id is None:
                return
            edit_fn = getattr(state.client, "edit_message", None)
            if callable(edit_fn):
                await edit_fn(chat_id=chat_id, message_id=external_id, text=body)
        except Exception as exc:
            print(f"[max-worker] edit_message error: {exc}")

    async def delete_message(self, cmd: dict):
        account_id = cmd["accountId"]
        payload = cmd.get("payload", {})
        external_id = str(payload.get("externalId") or "").strip()
        max_user_id = payload.get("maxUserId")
        phone = payload.get("phone", "")
        if not external_id:
            return
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            return
        try:
            _, chat_id = await self._resolve_target_chat(state, max_user_id, phone)
            if chat_id is None:
                return
            del_fn = getattr(state.client, "delete_message", None)
            if callable(del_fn):
                await del_fn(chat_id=chat_id, message_ids=[external_id], for_me=False)
        except Exception as exc:
            print(f"[max-worker] delete_message error: {exc}")


async def main():
    rdb = aioredis.from_url(REDIS_URL, decode_responses=True)
    manager = MaxManager(rdb)
    await manager.restore_saved_sessions()

    pubsub = rdb.pubsub()
    await pubsub.subscribe("worker:cmd:MAX")
    print("[max-worker] Listening on Redis channel worker:cmd:MAX")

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
                        payload.get("proxyUrl"),
                    )
                )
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
            print(f"[max-worker] Command handling error: {exc}")


if __name__ == "__main__":
    asyncio.run(main())
