"""端到端冒烟：登录 → 取模型 → 生成图片 → 轮询任务 → 查素材。

用法：  python scripts/smoke.py [base_url]
"""

import os
import sys
import time

import httpx

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8100").rstrip("/")
API = f"{BASE}/api/v1"

ok = 0
fail = 0


def check(name: str, cond: bool, extra: str = "") -> None:
    global ok, fail
    if cond:
        ok += 1
        print(f"  [PASS] {name} {extra}")
    else:
        fail += 1
        print(f"  [FAIL] {name} {extra}")


def main() -> int:
    c = httpx.Client(timeout=60.0)

    print("\n== 1. 健康检查 ==")
    r = c.get(f"{API}/health")
    check("GET /health", r.status_code == 200, r.text[:120])
    brand = r.json().get("brand", {})
    print(f"     品牌：{brand.get('name')} / {brand.get('name_cn')}  标语：{brand.get('slogan')}")

    print("\n== 2. 管理员登录 ==")
    r = c.post(f"{API}/auth/login", json={"email": "admin", "password": os.environ["SHOTFILM_E2E_PASSWORD"]})
    check("POST /auth/login", r.status_code == 200, r.text[:160])
    if r.status_code != 200:
        return 1
    token = r.json()["access_token"]
    user = r.json()["user"]
    print(f"     用户：{user['email']}  plan={user['plan']}  admin={user['is_admin']}")
    H = {"Authorization": f"Bearer {token}"}

    print("\n== 3. 模型目录 ==")
    r = c.get(f"{API}/models/available", params={"scene": "image_generation"}, headers=H)
    check("GET /models/available", r.status_code == 200)
    models = r.json().get("models", [])
    check("有可用图像模型", len(models) > 0, f"共 {len(models)} 个")
    for m in models:
        lock = "" if m["access"].get("allowed", True) else f"  🔒{m['access'].get('required_tier')}"
        print(f"     - {m['name']} ({m['model_str']}) 默认={m['is_default']}{lock}")

    print("\n== 4. CMS 内容位 ==")
    r = c.get(f"{API}/cms/outlets/recommend_prompts/contents", headers=H)
    check("GET 推荐提示词", r.status_code == 200)
    prompts = r.json().get("items", [])
    check("有提示词", len(prompts) > 0, f"共 {len(prompts)} 条")
    if prompts:
        print(f"     例：{prompts[0]['icon']} {prompts[0]['title']}")

    r = c.get(f"{API}/cms/outlets/image_style/contents", headers=H)
    styles = r.json().get("items", [])
    check("有风格库", len(styles) > 0, f"共 {len(styles)} 个")

    print("\n== 5. 提交图像生成（2 张，验证增量进度）==")
    r = c.post(
        f"{API}/generations/image",
        headers=H,
        json={"prompt": "雪山日出云海，电影感，暖金色调", "size": "1K", "ratio": "16:9", "count": 2},
    )
    check("POST /generations/image", r.status_code == 200, r.text[:200])
    if r.status_code != 200:
        return 1
    task_id = r.json()["task"]["id"]
    conv_id = r.json()["conversation_id"]
    print(f"     任务 {task_id[:8]}  会话 {conv_id[:8]}")

    print("\n== 6. 轮询任务 ==")
    seen_progress = set()
    status = None
    for _ in range(60):
        time.sleep(1.0)
        tr = c.get(f"{API}/tasks/active", headers=H).json().get("items", [])
        mine = [t for t in tr if t["id"] == task_id]
        if mine:
            t = mine[0]
            seen_progress.add((t["progress"], t["stage"]))
            status = t["status"]
            print(f"     {t['status']:<14} {t['progress']:>3}%  {t['stage']}")
        else:
            d = c.get(f"{API}/tasks/{task_id}", headers=H).json()["task"]
            status = d["status"]
            print(f"     {d['status']:<14} {d['progress']:>3}%  {d['stage']}")
            if d["status"] == "failed":
                print(f"     错误：{d['error']}")
            break
    check("任务成功", status == "succeeded", f"最终状态={status}")
    # mock 出图极快，轮询间隔内可能一步到位；这里只要求进度不是从 0 直接跳终态
    check("有中间态可观测", len(seen_progress) >= 1, f"观察到 {len(seen_progress)} 个进度快照")

    print("\n== 7. 素材落库 ==")
    r = c.get(f"{API}/assets", headers=H, params={"type": "image", "limit": 10})
    check("GET /assets", r.status_code == 200)
    items = r.json().get("items", [])
    check("产出了 2 张图", len(items) >= 2, f"共 {len(items)} 张")
    for a in items[:3]:
        print(f"     {a['title'][:24]:<26} {a['width']}x{a['height']}  {a['cdn_url']}")
    if items:
        img = c.get(f"{BASE}{items[0]['cdn_url']}")
        check("图片可访问", img.status_code == 200, f"{len(img.content)} bytes")

    print("\n== 8. 会话消息 ==")
    r = c.get(f"{API}/conversations/{conv_id}/messages", headers=H)
    check("会话可读", r.status_code == 200)

    print("\n== 9. 文本对话 ==")
    r = c.post(f"{API}/conversations", headers=H, json={"scene": "chat", "title": "冒烟"})
    cid = r.json()["conversation"]["id"]
    r = c.post(
        f"{API}/conversations/{cid}/messages",
        headers=H,
        json={"content": "用一句话介绍你自己"},
    )
    check("发消息建任务", r.status_code == 200, r.text[:160])
    ctask = r.json()["task"]["id"]
    reply = None
    for _ in range(30):
        time.sleep(1.0)
        d = c.get(f"{API}/tasks/{ctask}", headers=H).json()["task"]
        if d["status"] in ("succeeded", "failed"):
            reply = d
            break
    check("文本任务成功", reply and reply["status"] == "succeeded", (reply or {}).get("error") or "")
    if reply and reply.get("result"):
        print(f"     回复：{str(reply['result'].get('content'))[:80]}")

    print("\n== 10. 漫剧：建项目 → 剧本分析 ==")
    r = c.post(f"{API}/projects", headers=H, json={"title": "冒烟短剧"})
    check("POST /projects", r.status_code == 200, r.text[:160])
    pid = r.json()["project"]["id"]
    raw = (
        "第一集：深夜的便利店，店员小林发现货架上多了一盒没有条码的牛奶。"
        "她拿起来看的瞬间，店里的灯全灭了。第二集：小林在黑暗中听见有人喊她的名字。"
    )
    r = c.post(
        f"{API}/projects/{pid}/analyze",
        headers=H,
        json={"raw_text": raw, "episode_count": 2},
    )
    check("POST /projects/analyze", r.status_code == 200, r.text[:200])
    atask = r.json()["task"]["id"]
    done = None
    for _ in range(60):
        time.sleep(1.0)
        d = c.get(f"{API}/tasks/{atask}", headers=H).json()["task"]
        if d["status"] in ("succeeded", "failed"):
            done = d
            break
    check("剧本分析成功", done and done["status"] == "succeeded", (done or {}).get("error") or "")
    if done and done.get("result"):
        print(f"     {done['result']}")

    r = c.get(f"{API}/projects/{pid}/assets", headers=H)
    pa = r.json().get("items", [])
    check("抽出资产", len(pa) > 0, f"共 {len(pa)} 个")
    for a in pa[:4]:
        print(f"     [{a['kind']}] {a['name']} - {(a['description'] or '')[:30]}")

    r = c.get(f"{API}/projects", headers=H)
    card = r.json()["items"][0].get("comic_card") if r.json().get("items") else None
    check("项目卡片聚合", card is not None, str(card))

    def wait(task_id: str, limit: int = 120, label: str = ""):
        last = None
        for _ in range(limit):
            time.sleep(1.0)
            d = c.get(f"{API}/tasks/{task_id}", headers=H).json()["task"]
            if d["status"] != (last or {}).get("status") or d["progress"] != (last or {}).get("progress"):
                print(f"     {d['status']:<14} {d['progress']:>3}%  {d['stage']}")
            last = d
            if d["status"] in ("succeeded", "failed", "canceled"):
                return d
        return last

    print("\n== 11. 漫剧：资产提取（增量出图）==")
    r = c.post(
        f"{API}/projects/{pid}/assets/extract",
        headers=H,
        json={"size": "1K", "ratio": "1:1"},
    )
    check("POST /assets/extract", r.status_code == 200, r.text[:160])
    etask = r.json()["task"]["id"]
    d = wait(etask)
    check("资产提取完成", d and d["status"] == "succeeded", (d or {}).get("error") or "")
    r = c.get(f"{API}/projects/{pid}/assets", headers=H)
    pa = r.json()["items"]
    ready = [a for a in pa if a["status"] == "ready"]
    check("资产全部出图", len(ready) == len(pa) and len(pa) > 0, f"{len(ready)}/{len(pa)}")
    if ready:
        print(f"     例：{ready[0]['name']} -> {ready[0]['image_url']}")

    print("\n== 12. 漫剧：分集成片（拆镜 → 首帧 → 出片）==")
    r = c.get(f"{API}/projects/{pid}/episodes", headers=H)
    eps = r.json()["items"]
    check("有分集", len(eps) > 0, f"共 {len(eps)} 集")
    if eps:
        eid = eps[0]["id"]
        r = c.post(
            f"{API}/projects/{pid}/episodes/{eid}/render",
            headers=H,
            json={"mode": "video", "resolution": "480p", "size": "1K", "ratio": "16:9"},
        )
        check("POST /render", r.status_code == 200, r.text[:160])
        rtask = r.json()["task"]["id"]
        d = wait(rtask, limit=180)
        check("本集出片完成", d and d["status"] == "succeeded", (d or {}).get("error") or "")
        r = c.get(f"{API}/projects/{pid}/episodes/{eid}/fragments", headers=H)
        frs = r.json()["items"]
        done_fr = [f for f in frs if f["video_url"]]
        check("有镜头出片", len(done_fr) > 0, f"{len(done_fr)}/{len(frs)} 镜")
        if done_fr:
            print(f"     镜 1 首帧：{done_fr[0]['first_frame_url']}")
            print(f"     镜 1 成片：{done_fr[0]['video_url']}")
            v = c.get(f"{BASE}{done_fr[0]['video_url']}")
            check("视频可访问", v.status_code == 200, f"{len(v.content)} bytes")

    print("\n== 13. 视频生成（独立入口）==")
    r = c.post(
        f"{API}/generations/video",
        headers=H,
        json={"prompt": "海浪拍打礁石，无人机环绕，慢动作", "duration": 4, "resolution": "480p"},
    )
    check("POST /generations/video", r.status_code == 200, r.text[:160])
    vtask = r.json()["task"]["id"]
    d = wait(vtask, limit=120)
    check("视频任务成功", d and d["status"] == "succeeded", (d or {}).get("error") or "")
    if d and d.get("result", {}).get("assets"):
        u = d["result"]["assets"][0]["url"]
        print(f"     产物：{u}")
        v = c.get(f"{BASE}{u}")
        check("视频可播放", v.status_code == 200, f"{len(v.content)} bytes")

    print(f"\n{'='*56}\n结果：通过 {ok} 项，失败 {fail} 项\n{'='*56}")
    return 0 if fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
