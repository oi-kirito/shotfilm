"""本地 Krea2 角色设定板。只扩展本次提交的图，不修改用户保存的模板。"""

from copy import deepcopy

WORKFLOW_ID = "6b8d5cd7-5861-4e53-9235-b80fc232f892"
INSTANCE_TAG = "shotfilm-krea2-sheet"
LAYOUT = "左侧约三成画幅为正脸肩部近景，右侧依次为正面、严格侧面、背面全身，等高同基线，完整鞋履，纯浅灰背景，无字。"


def build_sheet(template: dict, prompt: str, tier: str, seed: int) -> dict:
    graph = deepcopy(template)
    text = graph["2"]["inputs"]
    if "【构图】" not in prompt:
        prompt = f"【构图】{LAYOUT}\n{prompt}"
    if "【风格】" not in prompt:
        prompt += "\n【风格】国漫电影半写实三维角色，清透柔光，低饱和，细腻发丝和织物。"
    text["正面提示词"] = prompt
    graph["3"]["inputs"]["随机种"] = seed
    if tier not in ("2K", "4K"):
        return graph
    text.update(宽度=2048, 高度=1152)
    if tier == "2K":
        return graph

    def add(kind, **inputs):
        key = str(len(graph) + 1)
        graph[key] = {"class_type": kind, "inputs": inputs}
        return [key, 0]

    def scale(image, w, h):
        return add("ImageScale", image=image, upscale_method="lanczos", width=w, height=h, crop="disabled")

    loader = graph["1"]["inputs"]
    model = add("UNETLoader", unet_name=loader["主模型"], weight_dtype=loader["精度"])
    for i in range(1, 10):
        key = f"LoRA_{i}"
        if loader[key + "_启用"]:
            model = add("LoraLoaderModelOnly", model=model, lora_name=loader[key],
                        strength_model=loader[key + "_强度"])
    clip = add("CLIPLoader", clip_name=loader["文本编码器"], type=loader["编码器类型"])
    vae = add("VAELoader", vae_name=loader["VAE"])
    detail = add("CLIPTextEncode", clip=clip, text=prompt + "\n保留原图造型，细化发丝和服装材质。")
    face = add("CLIPTextEncode", clip=clip, text=prompt + "\n保留原有五官与朝向，细化眼睑、瞳孔与发丝。")
    negative = add("ConditioningZeroOut", conditioning=detail)

    def refine(source, dest, x, y, w, h, *, portrait=False, zoom=1):
        part = add("ImageCrop", image=source, x=x, y=y, width=w, height=h)
        if zoom > 1:
            part = scale(part, w * zoom, h * zoom)
        latent = add("VAEEncode", pixels=part, vae=vae)
        sampled = add("KSampler", model=model, seed=(seed + x + y) % (2**53),
                      steps=5 if portrait else 3, cfg=1.0, sampler_name="euler", scheduler="simple",
                      positive=face if portrait else detail, negative=negative,
                      latent_image=latent, denoise=0.22 if portrait else 0.17)
        patch = add("VAEDecode", samples=sampled, vae=vae)
        if zoom > 1:
            patch = scale(patch, w, h)
        mask = add("SolidMask", width=w, height=h, value=1.0)
        edge = min(w, h) // 7 if portrait else 0
        mask = add("FeatherMask", mask=mask, left=edge or min(x, 144), top=edge or min(y, 144),
                   right=edge, bottom=edge)
        return add("ImageCompositeMasked", destination=dest, source=patch, mask=mask,
                   x=x, y=y, resize_source=False)

    # 3 × 2 块，各重叠 144 像素。脸部区域对应左侧特写、正面及侧面。
    base = out = scale(["3", 0], 3840, 2160)
    for y in (0, 1008):
        for x in (0, 1232, 2464):
            out = refine(base, out, x, y, 1376, 1152)
    for x, y, side, zoom in ((144, 224, 1152, 1), (1632, 8, 448, 2), (2368, 8, 448, 2)):
        out = refine(out, out, x, y, side, side, portrait=True, zoom=zoom)
    graph["4"]["inputs"]["images"] = out
    return graph
