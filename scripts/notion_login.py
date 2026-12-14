#!/usr/bin/env python3
"""Export a Notion login for TraceRace, on the user's own computer.

Run: python3 notion_login.py
The browser login is manual. Only Notion browser state is exported; passwords,
integration tokens and other sites' cookies are never requested or printed.
Missing Playwright dependencies are installed in an isolated user cache.
"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
import venv


LOGIN_URL = "https://app.notion.com/login"
NOTION_DOMAINS = ("notion.so", "notion.com", "notion.site")


def notion_host(host):
    host = (host or "").lower().lstrip(".").rstrip(".")
    return any(host == domain or host.endswith("." + domain)
               for domain in NOTION_DOMAINS)


def notion_state(state):
    """Do not transfer unrelated SSO provider cookies or browser storage."""
    cookies = [c for c in state.get("cookies", []) if notion_host(c.get("domain"))]
    origins = [o for o in state.get("origins", [])
               if urlsplit(o.get("origin", "")).scheme == "https"
               and notion_host(urlsplit(o.get("origin", "")).hostname)]
    if not any(c.get("name") in {"token_v2", "__Secure-token_v2", "__Host-token_v2"}
               and c.get("value") and (c.get("expires", -1) == -1
                                      or c.get("expires", 0) > time.time())
               for c in cookies):
        domains = sorted({c.get("domain", "") for c in cookies})
        raise ValueError(
            "未识别到可复用的 Notion 登录 cookie。请确认登录的是脚本打开的浏览器；"
            "若已登录，请把这条提示发给我。"
            f" 已检测到的 Notion cookie 域名：{', '.join(domains) or '无'}。"
        )
    return {"cookies": cookies, "origins": origins}


def write_private(path, state):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".notion-state-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(state, output, ensure_ascii=False)
            output.write("\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def ensure_playwright():
    if importlib.util.find_spec("playwright") is not None:
        return
    directory = Path.home() / ".cache" / "tracerace" / "notion-login-venv"
    python = directory / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if Path(sys.prefix).resolve() == directory.resolve():
        raise RuntimeError("Playwright 安装失败，请检查网络后重新运行。")
    print("正在为登录工具准备独立的 Python 环境……", flush=True)
    if not python.is_file():
        venv.EnvBuilder(with_pip=True).create(directory)
    subprocess.run([str(python), "-m", "pip", "install", "playwright>=1.51,<2"],
                   check=True)
    os.execv(str(python), [str(python), str(Path(__file__).resolve()), *sys.argv[1:]])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("notion_state.json"))
    args = parser.parse_args()
    output = args.output.expanduser().absolute()
    if output.exists() or output.is_symlink():
        parser.error("输出文件已存在；请用 --output 指定另一个文件，保留现有登录状态。")
    ensure_playwright()
    from playwright.sync_api import Error, sync_playwright

    print("Notion 登录工具 v2（兼容 app.notion.com）", flush=True)
    print("接下来请在浏览器中手动登录 Notion，并打开用于评测的 workspace。", flush=True)
    with sync_playwright() as playwright:
        try:
            browser = playwright.chromium.launch(channel="chrome", headless=False)
        except Error:
            try:
                browser = playwright.chromium.launch(headless=False)
            except Error:
                print("正在下载登录所需的 Chromium……", flush=True)
                subprocess.run([sys.executable, "-m", "playwright", "install", "chromium"],
                               check=True)
                browser = playwright.chromium.launch(headless=False)
        try:
            context = browser.new_context(locale="en-US")
            page = context.new_page()
            try:
                page.goto(LOGIN_URL, wait_until="domcontentloaded",
                          timeout=60000)
            except Error:
                print(f"自动打开页面超时。请在已打开的浏览器中访问 {LOGIN_URL}。")
            while True:
                input("登录完成且能看到 workspace 后，回到这里按 Enter 保存（Ctrl+C 取消）：")
                try:
                    # Include IndexedDB where supported, without requiring it.
                    try:
                        state = context.storage_state(indexed_db=True)
                    except TypeError:
                        state = context.storage_state()
                    state = notion_state(state)
                except ValueError as error:
                    print(str(error), flush=True)
                    continue
                write_private(output, state)
                break
        finally:
            browser.close()
    print(f"已保存登录状态：{output}")
    print("请将文件安全传输到服务器上 NOTION_STATE_PATH 指定的位置。")
    print("不要把文件内容或 cookie 粘贴到聊天中。服务器会继续验证登录并完成配置。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\n已取消；未完成登录时不会保存状态。", file=sys.stderr)
        raise SystemExit(130)
    except Exception as error:
        # Browser exception messages can contain session details; omit them.
        print(f"登录工具未完成（{type(error).__name__}）。请保留窗口提示并告诉我失败的步骤。",
              file=sys.stderr)
        raise SystemExit(1)
