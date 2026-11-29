"""
Google Colab 非交互式状态探测脚本（供 Quota Monitor Sidecar 调用）。

直接复用已安装的 `google-colab-cli`（`colab_cli`）的 Keyring 凭据与本地会话状态，
严格避免触发交互式 OAuth 终端输入，向 stdout 输出单行结构化 JSON。
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import sys
from typing import Any
from urllib.parse import quote

import requests
from google.auth.transport.requests import AuthorizedSession, Request
from google.oauth2.credentials import Credentials

from colab_cli.auth import (
    LEGACY_TOKEN_PATH,
    PUBLIC_SCOPES,
    _get_token_from_keyring,
    _save_token_to_keyring,
)
from colab_cli.client import COLAB_CLIENT_AGENT_HEADER, XSSI_PREFIX
from colab_cli.state import StateStore

COLAB_DOMAIN = "https://colab.research.google.com"
TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo"


def _strip_xssi(text: str) -> str:
    """剥离 Google Colab API 返回体中的 XSSI 防护前缀。"""
    if text.startswith(XSSI_PREFIX):
        return text[len(XSSI_PREFIX) :]
    if text.startswith(")]}'\r\n"):
        return text[6:]
    if text.startswith(")]}'"):
        return text[4:].lstrip("\r\n")
    return text


def _load_credentials_non_interactive() -> tuple[Credentials | None, str | None, str | None]:
    """从系统钥匙串（或旧版 token 文件）静默加载并按需刷新 OAuth2 凭据。"""
    creds: Credentials | None = None

    try:
        token_json = _get_token_from_keyring()
        if token_json:
            creds = Credentials.from_authorized_user_info(
                json.loads(token_json), PUBLIC_SCOPES
            )
    except Exception as exc:
        return None, "keyring_error", f"读取系统钥匙串 Colab 凭据失败：{exc}"

    if creds is None and os.path.exists(LEGACY_TOKEN_PATH):
        try:
            creds = Credentials.from_authorized_user_file(
                LEGACY_TOKEN_PATH, PUBLIC_SCOPES
            )
        except Exception as exc:
            return None, "token_invalid", f"读取本地旧版 Colab 凭据失败：{exc}"

    if creds is None:
        return (
            None,
            "not_authenticated",
            "尚未授权 Colab CLI，请在终端运行 `colab usage` 完成登录后刷新。",
        )

    if not creds.valid:
        if creds.expired and creds.refresh_token:
            try:
                creds.refresh(Request())
                try:
                    _save_token_to_keyring(creds.to_json())
                except Exception:
                    pass
            except Exception as exc:
                return (
                    None,
                    "token_expired",
                    f"Colab 登录凭据已过期且静默刷新失败，请在终端重新运行 `colab usage`：{exc}",
                )
        else:
            return (
                None,
                "token_expired",
                "Colab 登录凭据无效或缺少 refresh_token，请在终端重新运行 `colab usage`。",
            )

    return creds, None, None


def _colab_get_json(creds: Credentials, path: str) -> dict[str, Any]:
    """向 Colab 后端发起带超时保护的 GET 请求并解析 JSON。"""
    session = AuthorizedSession(creds)
    headers = {
        "Accept": "application/json",
        COLAB_CLIENT_AGENT_HEADER["key"]: COLAB_CLIENT_AGENT_HEADER["value"],
    }
    resp = session.request(
        "GET",
        f"{COLAB_DOMAIN}{path}",
        headers=headers,
        params={"authuser": "0"},
        timeout=8.0,
    )
    if resp.status_code in (401, 403):
        raise PermissionError(f"Colab 接口返回 HTTP {resp.status_code}，请重新执行 `colab usage` 授权。")
    if not resp.ok:
        raise RuntimeError(f"Colab 接口 {path} 返回 HTTP {resp.status_code}: {resp.reason}")
    body = _strip_xssi(resp.text)
    if not body:
        return {}
    return json.loads(body)


def _fetch_email(token: str | None) -> str:
    """非致命获取当前 OAuth2 Access Token 对应的 Google 邮箱。"""
    if not token:
        return ""
    try:
        resp = requests.get(
            TOKENINFO_URL,
            params={"access_token": token},
            timeout=4.0,
        )
        if resp.ok:
            info = resp.json()
            return str(info.get("email") or "")
    except Exception:
        pass
    return ""


def _normalize_accelerator(raw: Any) -> str:
    val = str(raw or "NONE").strip().upper()
    return "CPU" if val in ("", "NONE") else val


def _normalize_variant(raw: Any) -> str:
    if raw in (0, "0", "DEFAULT", None, ""):
        return "CPU"
    if raw in (1, "1", "GPU"):
        return "GPU"
    if raw in (2, "2", "TPU"):
        return "TPU"
    return str(raw)


def _normalize_shape(raw: Any) -> str:
    if raw in (1, "1", "HIGH_RAM", "High-RAM"):
        return "High-RAM"
    return "Standard"


def _load_local_sessions() -> dict[str, Any]:
    """只读读取本地 `colab-cli` 会话元数据，按 endpoint 建立映射。"""
    try:
        sessions = StateStore().list()
        return {s.endpoint: s for s in sessions.values() if getattr(s, "endpoint", None)}
    except Exception:
        return {}


def main() -> int:
    parser = argparse.ArgumentParser(description="Non-interactive Google Colab quota probe")
    parser.add_argument(
        "--include-email",
        action="store_true",
        help="Query oauth2 tokeninfo for bound account email",
    )
    args = parser.parse_args()

    creds, err_code, err_msg = _load_credentials_non_interactive()
    if creds is None:
        print(
            json.dumps(
                {"ok": False, "code": err_code or "auth_error", "error": err_msg},
                ensure_ascii=False,
            )
        )
        return 0

    try:
        with ThreadPoolExecutor(max_workers=3) as pool:
            fut_ccu = pool.submit(_colab_get_json, creds, "/tun/m/ccu-info")
            fut_assign = pool.submit(_colab_get_json, creds, "/tun/m/assignments")
            fut_email = (
                pool.submit(_fetch_email, creds.token) if args.include_email else None
            )

            ccu_info = fut_ccu.result()
            assign_info = fut_assign.result()
            email = fut_email.result() if fut_email is not None else ""
    except PermissionError as exc:
        print(
            json.dumps(
                {"ok": False, "code": "auth_failed", "error": str(exc)},
                ensure_ascii=False,
            )
        )
        return 0
    except requests.exceptions.Timeout:
        print(
            json.dumps(
                {
                    "ok": False,
                    "code": "network_timeout",
                    "error": "连接 Google Colab 超时，请检查网络或代理设置。",
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "code": "probe_error",
                    "error": f"获取 Colab 额度失败：{exc}",
                },
                ensure_ascii=False,
            )
        )
        return 0

    local_by_endpoint = _load_local_sessions()
    raw_assignments = assign_info.get("assignments") or []
    assignments = []

    for item in raw_assignments:
        endpoint = str(item.get("endpoint") or "")
        local_s = local_by_endpoint.get(endpoint)
        proxy_info = item.get("runtimeProxyInfo") or {}
        expires_sec = proxy_info.get("tokenExpiresInSeconds")

        last_exec = None
        if local_s and getattr(local_s, "last_execution", None):
            exec_file, exec_cell, exec_time = local_s.last_execution
            last_exec = {
                "file": exec_file,
                "cell": exec_cell,
                "time": exec_time,
            }

        running_task = getattr(local_s, "running", None) if local_s else None
        status = (
            "BUSY"
            if (local_s and running_task)
            else ("IDLE" if local_s else "REMOTE")
        )

        connect_url = ""
        if endpoint:
            backend_path = f"/tun/m/{endpoint}"
            connect_url = (
                f"{COLAB_DOMAIN}/notebooks/empty.ipynb"
                f"?dbu={quote(backend_path, safe='')}"
                f"#datalabBackendUrl={COLAB_DOMAIN}{backend_path}"
            )

        assignments.append(
            {
                "endpoint": endpoint,
                "name": local_s.name if local_s else None,
                "managedByCli": local_s is not None,
                "accelerator": _normalize_accelerator(item.get("accelerator")),
                "variant": _normalize_variant(item.get("variant")),
                "machineShape": _normalize_shape(item.get("machineShape")),
                "status": status,
                "runningTask": running_task,
                "lastExecution": last_exec,
                "tokenExpiresInSeconds": (
                    int(expires_sec) if isinstance(expires_sec, (int, float)) else None
                ),
                "url": connect_url,
            }
        )

    balance = float(ccu_info.get("currentBalance") or 0.0)
    rate = float(ccu_info.get("consumptionRateHourly") or 0.0)
    count = int(
        ccu_info.get("assignmentsCount")
        if ccu_info.get("assignmentsCount") is not None
        else len(assignments)
    )

    payload = {
        "ok": True,
        "email": email,
        "currentBalance": balance,
        "consumptionRateHourly": rate,
        "assignmentsCount": count,
        "eligibleGpus": [str(x) for x in (ccu_info.get("eligibleGpus") or [])],
        "ineligibleGpus": [str(x) for x in (ccu_info.get("ineligibleGpus") or [])],
        "eligibleTpus": [str(x) for x in (ccu_info.get("eligibleTpus") or [])],
        "assignments": assignments,
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
