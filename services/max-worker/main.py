import asyncio
import base64
import json
import os
import random
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Optional

import redis.asyncio as aioredis
from pymax import ExtraConfig, File, Message, Photo, QrAuthFlow, WebClient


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
        phones = cmd.get("payload", {}).get("phones", [])
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            print(f"[max-worker] check_contacts skipped: account {account_id} not connected")
            return

        results = []
        consecutive_errors = 0
        checked_in_window = 0

        for idx, p in enumerate(phones):
            if not state.client.is_connected:
                print(f"[max-worker] check_contacts stopped early at {idx}/{len(phones)}: disconnected")
                break

            attempts = 0
            stop_all = False

            while attempts < 3:
                attempts += 1
                try:
                    user = await state.client.search_by_phone(p)
                    consecutive_errors = 0
                    if user and getattr(user, "id", None):
                        results.append(
                            {
                                "phone": p,
                                "exists": True,
                                "externalId": str(user.id),
                            }
                        )
                    else:
                        results.append({"phone": p, "exists": False})
                    break
                except Exception as exc:
                    err_str = str(exc).lower()
                    # Only treat explicit "not found" responses as genuinely absent
                    is_not_found = (
                        "not found" in err_str
                        or "not_found" in err_str
                        or "contact.not.found" in err_str
                        or "user.not.found" in err_str
                        or "invalid phone" in err_str
                        or "phone.invalid" in err_str
                    )
                    if is_not_found:
                        consecutive_errors = 0
                        results.append({"phone": p, "exists": False})
                        break

                    # Rate limit / flood / temporary error: NEVER mark exists=False!
                    consecutive_errors += 1
                    print(
                        f"[max-worker] search_by_phone error for {p} "
                        f"(attempt {attempts}, consecutive={consecutive_errors}): {exc}"
                    )

                    if consecutive_errors >= 4:
                        print(
                            f"[max-worker] Stopping check_contacts at {idx}/{len(phones)} "
                            f"due to repeated rate-limit/errors (remaining phones left untouched)"
                        )
                        stop_all = True
                        break

                    backoff = 30 * (2 ** (consecutive_errors - 1))  # 30s, 60s, 120s
                    print(f"[max-worker] Backing off {backoff}s before retry...")
                    await asyncio.sleep(backoff)

            if len(results) >= 5:
                await self.publish("contacts.check_result", account_id, workspace_id, {"results": results})
                results = []

            if stop_all:
                break

            checked_in_window += 1
            if checked_in_window >= 15 and idx < len(phones) - 1:
                checked_in_window = 0
                pause = random.uniform(15.0, 22.0)
                print(f"[max-worker] Checked 15 phones, cooling down {pause:.1f}s...")
                await asyncio.sleep(pause)
            elif idx < len(phones) - 1:
                await asyncio.sleep(random.uniform(2.5, 4.5))

        if results:
            await self.publish("contacts.check_result", account_id, workspace_id, {"results": results})

    async def send_message(self, cmd: dict):
        account_id = cmd["accountId"]
        workspace_id = cmd["workspaceId"]
        payload = cmd.get("payload", {})
        message_id = payload.get("messageId")
        recipient_id = payload.get("recipientId")
        phone = payload.get("phone", "")
        max_user_id = payload.get("maxUserId")
        body = payload.get("body", "")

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
            target_user_id: Optional[int] = int(max_user_id) if max_user_id else None
            if target_user_id is None and phone:
                user = await state.client.search_by_phone(phone)
                if not user or not getattr(user, "id", None):
                    raise ValueError("Пользователь с таким номером не найден в MAX")
                target_user_id = int(user.id)

            if target_user_id is None:
                raise ValueError("Не удалось определить пользователя MAX")

            my_id = state.my_id
            if my_id is None:
                me = getattr(state.client, "me", None)
                contact = getattr(me, "contact", None) if me else None
                my_id = getattr(contact, "id", None) if contact else None
                state.my_id = my_id

            if my_id is None:
                raise ValueError("Не удалось получить ID текущего аккаунта MAX")

            chat_id = state.client.get_chat_id(my_id, target_user_id)
            media_b64 = payload.get("mediaBase64")
            media_name = payload.get("mediaName") or "file"
            media_mime = payload.get("mediaMime") or ""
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
        state = self.sessions.get(account_id)
        if not state or not state.client.is_connected:
            return

        if max_user_id and str(max_user_id) in state.last_incoming:
            chat_id, msg_id = state.last_incoming[str(max_user_id)]
            try:
                await state.client.read_message(chat_id=chat_id, message_id=msg_id)
            except Exception as exc:
                print(f"[max-worker] read_message error: {exc}")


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
