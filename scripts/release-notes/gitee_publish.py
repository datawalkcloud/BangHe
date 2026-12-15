#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把最新一次 GitHub Release 发布到 Gitee：建发行版 + 更新 raw 更新清单。

在 Gitee 服务器上执行（.workflow/gitee-publish.yml → build@python 步骤）。
GitHub Actions 发完 GitHub Release 后经 go-api 触发这条流水线
（scripts/release-notes/trigger_gitee_pipeline.py）；也可以在 Gitee Go 页面手动执行。
流水线跑的是它自己从 GitHub master 现取的那份（YAML 里的自举命令），不受 Gitee 镜像
同步滞后影响——Gitee Go 检出的是镜像仓，滞后时直接跑会用到旧逻辑（构建 #11 就这么红过）。

为什么搬到这里：从 GitHub 的 IP 调 Gitee v5 接口传附件撞过风控；Gitee Go 的构建机
在 Gitee 自己的网络里，推库与调接口都走内网侧，不再受这个限制。Gitee Go 云端没有
Windows runner，所以 Tauri + NSIS 的构建仍留在 GitHub。

流程（幂等，可重跑）：
  1. 定位目标 tag：TARGET_TAG 环境变量优先，否则取 GitHub「latest release」重定向；
  2. 从该 GitHub Release 下载 安装包 / latest.json / release_body.md（正文缺失时
     用最小正文兜底——补发 2026-11-25 之前打过 tag 的旧版本会碰到）；
  3. 造 orphan 工作树：只放 latest.json（安装包地址指向本次发行版附件）+ README，
     强推到 datawalkcloud/banghe-release 的 raw 分支——客户端 endpoints 首位读的就是
     这份清单当「稳定入口」，安装包本体不在 raw 上重复存一份；
     同一提交上打 tag 并推过去——Gitee 发行版绑 git tag，tag 不在创建接口直接失败；
  4. 建/复用发行版并挂安装包附件（含回读校验），两个仓各建一次：
     - datawalkcloud/banghe-release：下载入口仓，官网/README 指向它的发行版页面；
     - datawalkcloud/BangHe：源码镜像仓，项目首页「发行版」区要能直接看到最新版。
       镜像同步是手动/滞后的，tag 还没同步过去时从 GitHub 原样取过来推过去
       （提交与 GitHub 一致，之后的镜像同步不会打架）；
  5. 顺序是先建发行版、后推清单：客户端读到新清单时附件必须已经能下；
     清单本身也挂进发行版（releases/download/latest/latest.json，客户端 endpoints 首位），
     raw 分支那份是兜底；最后两份都回读版本。

凭据（Gitee Go 仓库级「通用变量」，界面配置，不进仓库；名字不能以 GITEE_ 开头）：
  BH_GITEE_TOKEN  必填，私人令牌（projects 权限）
  BH_GITEE_USER   可选，令牌所属账号登录名；缺省用令牌调 /api/v5/user 反查
建完变量还要在流水线里引用才会进构建（.workflow/gitee-publish.yml 的
variables.global 列表；可视化界面是「编辑流水线 → 变量设置 → 引用变量」）。
本地手工跑时用 GITEE_TOKEN / GITEE_USER 也行（同名变量优先取 BH_ 前缀的）。
其余可用环境变量覆盖：GITEE_OWNER / BH_RELEASE_REPO（发布仓名）/ BH_RELEASE_BRANCH /
GITEE_SRC_REPO / GH_REPO / TARGET_TAG。注意 Gitee Go 的系统参数 GITEE_REPO（当前仓库
path，带 /）和 GITEE_BRANCH（本次构建的分支）不能当发布仓名/镜像分支用，脚本不读它们。

退出码：0 成功或已是对应版本；2 参数/凭据/下载/接口/回读任一环节不对。
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "banghe-gitee-publish"
GITEE_HOST = "https://gitee.com"

OWNER = os.environ.get("GITEE_OWNER", "datawalkcloud").strip()


def _repo_name() -> str:
    # Gitee Go 有系统参数 GITEE_REPO（当前仓库 path，形如 owner/name），不能当发布仓名；
    # 只接受不含 / 的值，否则回落到缺省的 banghe-release。
    for name in ("BH_RELEASE_REPO", "GITEE_REPO"):
        val = os.environ.get(name, "").strip()
        if val and "/" not in val:
            return val
    return "banghe-release"


REPO = _repo_name()
# 源码镜像仓（Gitee Go 流水线所在的仓），发行版在那边也建一份
SRC_REPO = os.environ.get("GITEE_SRC_REPO", "BangHe").strip()
# Gitee Go 的系统参数 GITEE_BRANCH 是本次构建的分支，别拿它当下载镜像仓的分支。
BRANCH = os.environ.get("BH_RELEASE_BRANCH", "").strip() or "master"
GH_REPO = os.environ.get("GH_REPO", "datawalkcloud/BangHe").strip()


def env_first(*names: str) -> str:
    for name in names:
        val = os.environ.get(name, "").strip()
        if val:
            return val
    return ""


# Gitee Go 的「通用变量」不许用 GITEE_ 前缀（系统级参数占用），流水线里配的是
# BH_GITEE_TOKEN / BH_GITEE_USER；GITEE_* 留给本地手工跑与 GitHub Actions。
TOKEN = env_first("BH_GITEE_TOKEN", "GITEE_TOKEN")
if not TOKEN:
    # 构建机自带一份用于检出的 Basic 凭据（git extraheader）。通用变量没接上的话
    # 直接沿用这份——能否跨仓推送由 Gitee 侧的权限决定，不行会在第一次接口/推送上报错。
    try:
        from gitee_probe import extraheader_token

        TOKEN = extraheader_token()[1]
    except Exception:
        TOKEN = ""
    if TOKEN:
        print("BH_GITEE_TOKEN 没进环境，改用构建机检出凭据充当令牌", flush=True)

ASSET_TPL = "banghe-{version}-windows-x64-setup.exe"

# 判定发布成败一律走 git/v5（直读仓库，强推完即新）：发行版附件 + raw 分支清单。
# 客户端 endpoints 首位的 `releases/download/latest/latest.json` 会 302 到 foruda，
# Gitee CDN 按分钟级滞后——构建 #13/#1.4.3 实测：tag、附件、raw、镜像发行版全都做完了，
# 别名还回旧版，把它当门槛就把已经发成功的发布判成红（每版必红 = 用户说的"老是失败"）。
# 所以别名这条只"尽力等一等"（信息性、软失败），超时不退码；真正的成败看下面两项权威校验。
REL_READBACK_TRIES = 6    # 别名 latest 的尽力轮询，暖了就早退；不再是发布成败的判据
REL_READBACK_WAIT = 10
RAW_READBACK_TRIES = 9    # raw 分支清单（v5 contents 读 git），这是权威判据之一
RAW_READBACK_WAIT = 10

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
RELEASE_SCRIPT = os.path.join(SCRIPT_DIR, "gitee_release.py")


def log(msg: str) -> None:
    print(msg, flush=True)


def fail(msg: str) -> None:
    print(f"::error::{msg}", file=sys.stderr, flush=True)
    sys.exit(2)


def http(url: str, *, method: str = "GET", timeout: int = 60, headers: dict | None = None,
         dest: str | None = None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, method=method,
                                 headers={"User-Agent": UA, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if dest:
                with open(dest, "wb") as f:
                    shutil.copyfileobj(resp, f)
                return resp.status, b""
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:
        return 0, str(e).encode("utf-8", "replace")


def resolve_tag() -> str:
    tag = os.environ.get("TARGET_TAG", "").strip()
    if tag:
        return tag
    # github.com 的 latest 重定向不带 API 配额；被墙/超时时依次退到 gh-proxy 与 JSON 接口
    redirect_urls = [
        f"https://github.com/{GH_REPO}/releases/latest",
        f"https://gh-proxy.com/https://github.com/{GH_REPO}/releases/latest",
    ]
    for url in redirect_urls:
        try:
            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=40) as resp:
                final = resp.geturl()
        except urllib.error.HTTPError as e:
            final = e.geturl() if hasattr(e, "geturl") else ""
        except Exception as e:
            log(f"  解析 latest 失败（{url}）：{e}")
            continue
        m = re.search(r"/releases/tag/(v[0-9][^/?#]*)", final or "")
        if m:
            return m.group(1)
        log(f"  解析 latest 未拿到 tag（{url} → {final}）")
    api_urls = [
        f"https://api.github.com/repos/{GH_REPO}/releases/latest",
        f"https://gh-proxy.com/https://api.github.com/repos/{GH_REPO}/releases/latest",
    ]
    for url in api_urls:
        status, body = http(url, timeout=40, headers={"Accept": "application/vnd.github+json"})
        if status == 200:
            try:
                tag = json.loads(body).get("tag_name") or ""
            except ValueError:
                tag = ""
            if tag:
                return tag
        log(f"  解析 latest 失败（{url}）：HTTP {status}")
    fail("定位不到最新 GitHub Release 的 tag（GitHub 网络不通？）。"
         "可在 Gitee Go 给这次构建设环境变量 TARGET_TAG=vX.Y.Z 后重跑。")


def download(tag: str, name: str, dest: str, *, optional: bool = False) -> bool:
    bases = [
        f"https://gh-proxy.com/https://github.com/{GH_REPO}/releases/download/{tag}",
        f"https://github.com/{GH_REPO}/releases/download/{tag}",
    ]
    for base in bases:
        url = f"{base}/{name}"
        if os.path.exists(dest):
            os.remove(dest)
        status, _ = http(url, timeout=300, dest=dest)
        if status == 200 and os.path.isfile(dest) and os.path.getsize(dest) > 0:
            size = os.path.getsize(dest)
            log(f"  下载 {name}（{size / 1048576:.1f} MB）← {url}")
            return True
        log(f"  下载失败（HTTP {status}）：{url}")
    if optional:
        return False
    fail(f"从 GitHub Release {tag} 下载不到 {name}（直连与 gh-proxy 都失败）")


def raw_manifest() -> dict | None:
    """读下载镜像仓当前那份 latest.json，读不到回 None。

    先走 v5 contents 接口：它直接读 git，强推完立刻拿得到新内容。raw 直链会 302 到
    foruda 的签名地址，CDN 滞后几十秒（构建 #11 实测：推送后 32 秒仍回旧版），拿它判
    「有没有推上去」会把已经成功的发布判成失败。
    """
    status, body = http(
        f"https://gitee.com/api/v5/repos/{OWNER}/{REPO}/contents/latest.json"
        f"?ref={BRANCH}", timeout=30)
    if status == 200:
        try:
            blob = json.loads(body).get("content") or ""
            return json.loads(base64.b64decode(blob).decode("utf-8"))
        except Exception:
            pass
    status, body = http(
        f"{GITEE_HOST}/{OWNER}/{REPO}/raw/{BRANCH}/latest.json?t={int(time.time())}",
        timeout=30)
    if status != 200:
        return None
    try:
        return json.loads(body.decode("utf-8"))
    except ValueError:
        return None


def raw_is_ready(man: dict | None, version: str, tag: str) -> bool:
    """raw 那份既是本次版本、安装包地址又已改指发行版附件，才算到位。

    只看版本号会漏掉「同 tag 重跑但 raw 还是上一版脚本推的旧版式」：那种清单版本号对得上，
    安装包却还挂在 raw 上，跳过推送就让新加的发行版附件白挂。
    """
    if not man or man.get("version") != version:
        return False
    plat = (man.get("platforms") or {}).get("windows-x86_64") or {}
    return f"/{OWNER}/{REPO}/releases/download/{tag}/" in (plat.get("url") or "")


def gitee_get(url: str, tries: int = 4, wait: int = 4) -> tuple[int, bytes]:
    """读 Gitee v5 接口，命中突发限流（403/429 / "Rate Limit" / 反爬页）时退避重试。

    返回最后一次 (status, body)。用于把「附件其实都在、只是这一读被限」的权威核对
    不至于误判成附件不全而 fail 整条已成功的发布。
    """
    status, body = 0, b""
    for attempt in range(tries + 1):
        status, body = http(url, timeout=40)
        text = body.decode("utf-8", "replace") if isinstance(body, bytes) else ""
        rate = status in (403, 429) or "Rate Limit" in text or "反爬虫" in text
        if rate and attempt < tries:
            delay = wait * (attempt + 1)
            log(f"  Gitee 读接口限流（HTTP {status}），等 {delay}s 重试 {attempt + 1}/{tries}")
            time.sleep(delay)
            continue
        break
    return status, body


def release_asset_names(repo: str, tag: str) -> list[str]:
    """发行版实际挂着的附件名（走 v5 接口，绕开附件直链的 CDN）；查不到回空列表。"""
    api = "https://gitee.com/api/v5"
    status, body = gitee_get(f"{api}/repos/{OWNER}/{repo}/releases/tags/{urllib.parse.quote(tag)}")
    if status != 200:
        return []
    try:
        rid = int(json.loads(body).get("id"))
    except (ValueError, TypeError):
        return []
    status, body = gitee_get(f"{api}/repos/{OWNER}/{repo}/releases/{rid}/attach_files")
    if status != 200:
        return []
    try:
        return [a.get("name") for a in json.loads(body)]
    except ValueError:
        return []


def push_user() -> str:
    user = env_first("BH_GITEE_USER", "GITEE_USER")
    if user:
        return user
    status, body = http(
        f"https://gitee.com/api/v5/user?access_token={urllib.parse.quote(TOKEN)}", timeout=30)
    if status == 200:
        try:
            login = json.loads(body).get("login")
            if login:
                return login
        except ValueError:
            pass
    # Gitee 也接受把 oauth2 当 HTTPS 用户名，令牌当密码
    return "oauth2"


def git(*args: str, cwd: str, env: dict | None = None, hint: str = "",
        soft: bool = False) -> str | None:
    proc = subprocess.run(["git", *args], cwd=cwd, env=env, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        msg = f"git {' '.join(args)} 失败：\n{proc.stderr.strip() or proc.stdout.strip()}{hint}"
        if soft:
            # soft=True：只告警并回 None，让调用方决定降级——用于 BangHe 镜像那份非关键的展示用发行版
            log(f"::warning::{msg}")
            return None
        fail(msg)
    return proc.stdout


def ensure_src_tag(repo: str, tag: str, auth: list[str], env: dict,
                   soft: bool = False) -> bool:
    """源码镜像仓里也得有同一个 tag，发行版才建得起来。返回 tag 是否已到位。

    镜像同步是手动/滞后的，刚发的 tag 多半还没过去。从 GitHub 原样取这个 tag 再推，
    指向的提交与 GitHub 一致；别推 orphan 里的同名 tag——那会让之后的镜像同步对不上。

    soft=True 时任一步失败都不 fail 整条流水线，只告警并回 False：这份只是镜像展示用，
    下载/更新入口都在 REPO，不该因它把已经成功的发布判红。
    """
    src_url = f"{GITEE_HOST}/{OWNER}/{SRC_REPO}.git"
    listed = git("ls-remote", src_url, f"refs/tags/{tag}", cwd=repo, env=env, soft=soft)
    if listed is None:
        return False  # soft 模式下 ls-remote 都没成，已告警
    if listed.strip():
        return True
    log(f"{SRC_REPO} 还没有 tag {tag}（镜像未同步），从 GitHub 取过来再推")
    hint = (f"\n（Gitee 构建机连不上 GitHub：到 Gitee 的 {SRC_REPO} 仓库页点「同步」把 tag"
            f"带过来，再重跑这条流水线；或给构建配 TARGET_TAG 后重跑）")
    if git("fetch", "-q", "--no-tags", f"https://github.com/{GH_REPO}.git",
           f"+refs/tags/{tag}:refs/banghe-src/{tag}", cwd=repo, env=env,
           hint=hint, soft=soft) is None:
        return False
    if git(*auth, "push", "-q", src_url, f"refs/banghe-src/{tag}:refs/tags/{tag}",
           cwd=repo, env=env, hint=hint, soft=soft) is None:
        return False
    log(f"已把 tag {tag} 推到 {SRC_REPO}")
    return True


def make_release(repo_name: str, tag: str, version: str, body_path: str, ref: str,
                 assets: list[str], hard: bool = True) -> None:
    log(f"建/复用 Gitee 发行版 {repo_name} 并挂附件（含回读校验）")
    proc = subprocess.run(
        [sys.executable, RELEASE_SCRIPT,
         "--owner", OWNER, "--repo", repo_name, "--tag", tag, "--version", version,
         "--title", f"磅禾粮站收粮系统 {version}", "--body-file", body_path,
         "--ref", ref, "--assets", *assets],
        env={**os.environ, "GITEE_TOKEN": TOKEN})
    if proc.returncode != 0:
        msg = f"{repo_name} 的发行版步骤失败（退出码 {proc.returncode}），见上方输出"
        if hard:
            fail(msg)
        # hard=False：镜像展示用那份失败只告警，不把已经成功的发布整条判红
        log(f"::warning::{msg}")


def fetch_json(url: str) -> dict:
    """匿名读一个公开 URL 的 JSON，失败回空字典（用于回读发行版里的清单）。"""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read() or b"{}")
    except Exception:
        return {}


def build_tree(work: str, tag: str, manifest: dict) -> tuple[str, str]:
    """造 orphan 工作树：只放 latest.json 指针，安装包本体走发行版附件。

    返回 (仓库目录, 改写后的 latest.json 路径)——后者要挂进发行版当附件。
    """
    repo = os.path.join(work, "repo")
    os.makedirs(repo)
    version = manifest["version"]
    asset = ASSET_TPL.format(version=version)

    # 安装包地址指向本次发行版的附件；签名与版本原样保留（仍是同一把 minisign 公钥）
    relbase = f"{GITEE_HOST}/{OWNER}/{REPO}/releases/download/{tag}"
    for plat in (manifest.get("platforms") or {}).values():
        plat["url"] = f"{relbase}/{asset}"
    manifest_out = os.path.join(repo, "latest.json")
    with open(manifest_out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write("\n")

    with open(os.path.join(repo, "README.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write("# 磅禾粮站收粮系统 · 在线更新\n\n"
                f"当前版本：{version}\n\n"
                f"安装包在发行版页面：{GITEE_HOST}/{OWNER}/{REPO}/releases/latest\n\n"
                "本仓只在 raw 分支放一份 latest.json（客户端在线更新的稳定入口），"
                "安装包本体一律从发行版附件下载。\n")
    return repo, manifest_out


def main() -> None:
    if not TOKEN:
        fail("没有 GITEE_TOKEN：通用变量建了不等于生效，流水线必须在 variables.global "
             "列表里引用它（可视化界面里是「编辑流水线 → 变量设置 → 引用变量」，"
             "保存后写进 YAML 的就是这个列表）——没被引用的变量不会进构建环境。"
             "见 .workflow/gitee-publish.yml 的 variables.global")

    if "${" in TOKEN:
        fail("BH_GITEE_TOKEN 拿到的还是 ${...} 字面量：变量被引用了但值没替换进构建。"
             "到「编辑流水线 → 变量设置 → 引用变量」确认 BH_GITEE_TOKEN 已勾选并保存，"
             "再在「通用变量」里确认值不是占位符")

    tag = resolve_tag()
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        fail(f"tag「{tag}」不是 vX.Y.Z 形态，安装包名与发行版标题会对不齐")
    version = tag[1:]
    log(f"目标：GitHub {GH_REPO} Release {tag} → Gitee {OWNER}/{REPO}"
        + (f" + {OWNER}/{SRC_REPO}" if SRC_REPO and SRC_REPO != REPO else ""))

    work = tempfile.mkdtemp(prefix="gitee-publish-")
    try:
        asset_name = ASSET_TPL.format(version=version)
        # 附件名取版本化文件名：发行版里看到的名字要和客户端清单里的一致
        exe = os.path.join(work, asset_name)
        manifest_path = os.path.join(work, "latest.json")
        body_path = os.path.join(work, "release_body.md")
        download(tag, asset_name, exe)
        if os.path.getsize(exe) < 1024 * 1024:
            fail(f"下载到的安装包只有 {os.path.getsize(exe)} B，不像安装包本体")
        download(tag, "latest.json", manifest_path)
        # 正文缺失只发生在补发旧版本时（release_body.md 是 2026-11-25 才作为附件上传的）
        if not download(tag, "release_body.md", body_path, optional=True):
            log("  这次 Release 没有 release_body.md，用最小正文兜底（补发旧版本的情况）")
            with open(body_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(f"磅禾粮站收粮系统 {version}\n\n"
                        f"安装包见本页附件；完整更新说明见 GitHub Release：\n"
                        f"https://github.com/{GH_REPO}/releases/tag/{tag}\n")

        try:
            with open(manifest_path, encoding="utf-8") as f:
                manifest = json.load(f)
        except ValueError as e:
            fail(f"下载到的 latest.json 不是 JSON：{e}")
        if manifest.get("version") != version:
            fail(f"latest.json 版本 {manifest.get('version')} 与 tag {tag} 对不上")
        if not (manifest.get("platforms") or {}).get("windows-x86_64", {}).get("signature"):
            fail("latest.json 缺 windows-x86_64 签名，客户端会验签失败拒装")
        with open(body_path, encoding="utf-8") as f:
            if not f.read().strip():
                fail("下载到的 release_body.md 是空的（GitHub Release 漏传了？）")

        repo, gitee_manifest = build_tree(work, tag, manifest)
        git("init", "-q", ".", cwd=repo)
        git("config", "user.email", "ci@datawalk.cn", cwd=repo)
        git("config", "user.name", "BangHe CI", cwd=repo)
        git("add", "-A", cwd=repo)
        git("commit", "-qm", f"sync {version}", cwd=repo)
        git("tag", "-f", tag, cwd=repo)

        user = push_user()
        cred = os.path.join(work, "git-credentials")
        with open(cred, "w", encoding="utf-8") as f:
            f.write(f"https://{urllib.parse.quote(user, safe='')}:"
                    f"{urllib.parse.quote(TOKEN, safe='')}@gitee.com\n")
        os.chmod(cred, 0o600)
        # 令牌只落在临时凭据文件里：不进 argv、不进 URL、不进报错信息。
        # 路径转正斜杠——git 把 helper 值当命令解析，Windows 反斜杠会被当转义。
        helper = f"credential.helper=store --file={cred.replace(os.sep, '/')}"
        auth = ["-c", "credential.helper=", "-c", helper]
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        env.pop("GIT_ASKPASS", None)

        url = f"{GITEE_HOST}/{OWNER}/{REPO}.git"
        # 顺序要紧：先把 tag 与发行版附件落地，最后才推 latest.json 指针——
        # 客户端读到新清单时，清单里的附件地址必须已经能下。
        git(*auth, "push", "-f", "-q", url, f"refs/tags/{tag}", cwd=repo, env=env)
        log(f"已推 tag {tag}")
        # 附件顺序：先安装包、后清单——客户端拿到清单时清单里的地址必须已经能下
        make_release(REPO, tag, version, body_path, tag, [exe, gitee_manifest])

        if raw_is_ready(raw_manifest(), version, tag):
            log(f"raw 清单已是 {version} 且指向发行版附件，跳过 branch 推送")
        else:
            git(*auth, "push", "-f", "-q", url, f"HEAD:refs/heads/{BRANCH}", cwd=repo, env=env)
            log(f"已强推 {REPO}@{BRANCH}（只保留 latest.json 指针，不累积历史）")

        src_skipped = False
        if SRC_REPO and SRC_REPO != REPO:
            # 镜像源码仓那份只是首页展示用，不影响任何下载/更新入口（那些都在 {REPO}）。
            # 整段软失败：tag 没同步过去、构建机连不上 GitHub、或建发行版接口出错，
            # 都只告警——别把已经成功的发布整条判红（这正是每次镜像滞后都红的原因）。
            if ensure_src_tag(repo, tag, auth, env, soft=True):
                make_release(SRC_REPO, tag, version, body_path, "master",
                             [exe, gitee_manifest], hard=False)
            else:
                src_skipped = True
                log(f"::warning::{SRC_REPO} 镜像仓 tag {tag} 未就绪，其展示用发行版已跳过；"
                    f"下载与更新入口在 {REPO}，本次发布不受影响。")

        # —— 成败以 git/v5 权威事实判定，别名 latest 的 CDN 滞后不判红 ——
        # 1) 发行版附件（v5，直读库、不受 CDN 影响）：安装包与 latest.json 都得挂上。
        names = release_asset_names(REPO, tag)
        if "latest.json" not in names or asset_name not in names:
            fail(f"发行版 {tag} 附件不全（实际 {names or '（空）'}，应含 {asset_name} 与 latest.json）。"
                 "\n（只有安装包 = 流水线跑的是 Gitee 镜像仓 master 的旧脚本："
                 "先在 Gitee 仓库页点「同步」把改动带过去，再重跑）")

        # 2) raw 分支清单（v5 contents 读 git，强推完即新）：版本对、安装包已改指发行版附件。
        #    这是客户端 endpoints 的兜底入口，也是判发布的硬依据。
        for i in range(RAW_READBACK_TRIES):
            if raw_is_ready(raw_manifest(), version, tag):
                log(f"raw 更新清单已就位：{GITEE_HOST}/{OWNER}/{REPO}/raw/{BRANCH}/latest.json"
                    f"（版本 {version}，安装包走发行版附件，"
                    f"第 {i + 1}/{RAW_READBACK_TRIES} 次回读）")
                break
            if i + 1 < RAW_READBACK_TRIES:
                log(f"  第 {i + 1}/{RAW_READBACK_TRIES} 次回读 raw 清单未就位，"
                    f"等 {RAW_READBACK_WAIT}s 再试")
                time.sleep(RAW_READBACK_WAIT)
        else:
            fail(f"raw {BRANCH} 上的 latest.json 回读不到版本 {version} 的发行版附件地址"
                 f"（已等 {RAW_READBACK_TRIES * RAW_READBACK_WAIT}s），客户端只剩 GitHub 那条兜底")

        # 3) 别名 latest（客户端 endpoints 首位）：尽力等 CDN 热起来，滞后只告警不判红。
        #    此刻 raw 已确认到位，客户端即便拉到旧别名也会退到 raw；别名随后自行刷新。
        rel_manifest = (f"{GITEE_HOST}/{OWNER}/{REPO}"
                        f"/releases/download/latest/latest.json")
        alias_ok = False
        for i in range(REL_READBACK_TRIES):
            if fetch_json(rel_manifest).get("version") == version:
                alias_ok = True
                log(f"发行版更新清单别名已生效：{rel_manifest}（版本 {version}，"
                    f"第 {i + 1}/{REL_READBACK_TRIES} 次回读）")
                break
            if i + 1 < REL_READBACK_TRIES:
                time.sleep(REL_READBACK_WAIT)
        if not alias_ok:
            log(f"::warning::{rel_manifest} 仍回旧版（foruda CDN 分钟级滞后），但发行版附件与 raw "
                f"清单都已确认 {version}，判定发布成功；别名会自行热起来，期间客户端退到 raw 兜底。")

        # 4) 镜像源码仓的发行版（首页展示用）：缺了不影响下载入口（在 {REPO}），只提示。
        #    上面已软跳过的不再重复告警，也不打印指向未建成页面的死链。
        src_ready = False
        if SRC_REPO and SRC_REPO != REPO and not src_skipped:
            src_names = release_asset_names(SRC_REPO, tag)
            src_ready = "latest.json" in src_names and asset_name in src_names
            if not src_ready:
                log(f"::warning::{SRC_REPO} 的 {tag} 发行版附件不含 latest.json（{src_names or '（空）'}）；"
                    f"下载入口在 {REPO}，不影响本次发布，可稍后单独补。")

        log(f"发行版页面：{GITEE_HOST}/{OWNER}/{REPO}/releases/tag/{tag}")
        if src_ready:
            log(f"           {GITEE_HOST}/{OWNER}/{SRC_REPO}/releases/tag/{tag}")
        log("Gitee 发布完成：raw 下载镜像与发行版已更新（别名 latest 的 CDN 刷新可能有分钟级滞后）")
        return
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()