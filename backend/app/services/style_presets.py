"""项目画面风格的唯一来源（后端）。

和前端 `frontend/src/lib/comic.ts` 的 STYLE_PRESETS / LEGACY_STYLE_MAP 一一对应
（tests/test_style_presets.py 会读 comic.ts 源码校验，改一边必须同步另一边）。

生效风格的决定顺序（素材图、片段视频提示词、H3 英文稿、画布出图都走这里）：
1. 项目 config.style_prompt（用户自定义 / 选预设时前端写入的正向词）；
2. config.style_key 对应的预设（含旧 key 映射）；
3. prod_style == "realistic" 时用「电影级写实」预设；
4. 最后才是 DEFAULT_STYLE（国漫）。

U24 实测：项目选了「电影级写实」，但 style_prompt 为空，后端一律退回国漫 DEFAULT_STYLE，
定妆图按国漫出、视频按写实出，画风对不上。
"""

from __future__ import annotations

import re

DEFAULT_STYLE = "国漫风格，电影感构图，干净线条，鲜明色彩，高质量"
DEFAULT_STYLE_KEY = "cinematic-realism"
REALISTIC_STYLE_KEY = "cinematic-realism"

# 写实项目的 H3 英文稿：风格段之外再钉一条英文负向句（卡通、动漫、3D 渲染感）。
LIVE_ACTION_NEGATIVE_EN = (
    "Avoid any cartoon, anime, illustration, 3D render or CG look, plastic skin, over-smoothed skin "
    "and over-sharpened detail."
)


class StylePreset:
    """一个风格预设（只读）。"""

    __slots__ = ("key", "label", "category", "prod_style", "prompt", "negative")

    def __init__(self, *, key: str, label: str, category: str, prod_style: str, prompt: str, negative: str) -> None:
        self.key, self.label, self.category = key, label, category
        self.prod_style, self.prompt, self.negative = prod_style, prompt, negative

    def __repr__(self) -> str:
        return f"StylePreset({self.key!r})"


STYLE_PRESETS: dict[str, StylePreset] = {
    "cinematic-realism": StylePreset(
        key="cinematic-realism", label="电影级写实", category="真人电影级", prod_style="realistic",
        prompt="电影级照片写实感，真人电影剧照质感，自然的人体比例，真实皮肤纹理，符合叙事动机的光线，35毫米镜头，浅景深，细腻胶片颗粒，体积感氛围，专业电影调色，真实可信的场景美术设计，克制而自然的情绪表演，高端电影画面",
        negative="卡通，动漫，三维渲染感，塑料皮肤，过度磨皮，过度锐化，低质量，模糊，水印，标志，文字，字幕，畸形手部，多余手指",
    ),
    "classic-film-noir": StylePreset(
        key="classic-film-noir", label="经典黑色电影", category="真人电影级", prod_style="realistic",
        prompt="经典黑白黑色电影风格，低调布光，强烈明暗对照，深重阴影，湿润路面的反光，百叶窗投射的条纹阴影，烟雾弥漫的氛围，复古胶片颗粒，戏剧化剪影，压抑的都市夜色，紧张的电影构图",
        negative="明亮日光，彩色调色板，平淡光线，欢快氛围，光滑的三维质感，卡通，动漫，低对比度，水印，标志，文字，字幕，模糊",
    ),
    "japanese-film-look": StylePreset(
        key="japanese-film-look", label="日式胶片风格", category="真人电影级", prod_style="realistic",
        prompt="日式真人电影质感，安静的自然主义，柔和的阴天日光，低饱和色彩，温和对比度，真实的日常生活场景，细腻胶片颗粒，克制的构图，情绪静止感，带有生活痕迹的细节，季节氛围，含蓄的电影化取景",
        negative="过度戏剧化的光线，好莱坞大片感，霓虹赛博朋克，高饱和度，光泽商业渲染感，动漫，卡通，三维质感，过度虚化，文字，标志，水印",
    ),
    "hong-kong-cinema": StylePreset(
        key="hong-kong-cinema", label="港片风格", category="真人电影级", prod_style="realistic",
        prompt="港片电影氛围，密集的都市街道，湿润柏油路，霓虹招牌，钠蒸气路灯，手持摄影的动感，戏剧化逆光，烟雾缭绕的巷道氛围，富有表现力的近距离构图，粗粝而浪漫的情绪张力，20世纪90年代都市电影色彩，电影化运动模糊",
        negative="干净的未来城市，空旷街道，无菌感棚拍光线，粉彩童话风，动漫，卡通，光泽三维质感，低质量，模糊，水印，标志，可读文字，字幕",
    ),
    "symmetrical-fairy-tale": StylePreset(
        key="symmetrical-fairy-tale", label="对称童话电影", category="真人电影级", prod_style="realistic",
        prompt="对称式电影构图，居中的人物取景，粉彩色彩，复古场景美术设计，平视正面摄影机角度，精心排列的道具，童话书般的真人电影场景，奇幻而冷面克制的氛围，复古服装细节，干净的几何化布景，柔和漫射光",
        negative="混乱构图，手持纪实感，粗粝黑暗，恐怖氛围，高饱和霓虹，动漫，卡通，三维玩具质感，文字，标志，水印，模糊",
    ),
    "warm-hand-drawn-anime": StylePreset(
        key="warm-hand-drawn-anime", label="温暖手绘动画", category="日式动漫", prod_style="3d",
        prompt="温暖手绘动画电影质感，绘画感水彩背景，柔和赛璐璐着色角色，温柔自然光，细节丰富且有生活气息的环境，奇幻冒险氛围，有机自然的形状，温暖大地色调，手工插画纹理，富有情感的绘本氛围",
        negative="照片写实，生硬的三维渲染，计算机生成的塑料质感，粗粝写实风，恐怖感，低质量，模糊，水印，标志，文字，字幕，畸形手部",
    ),
    "modern-cel-anime": StylePreset(
        key="modern-cel-anime", label="现代赛璐璐日漫", category="日式动漫", prod_style="3d",
        prompt="现代赛璐璐日式动漫，干净利落的线稿，富有表现力的眼睛，清晰锐利的剪影，鲜艳但受控的色彩，细节丰富的人物设计，电影化动漫背景，精致的主视觉构图，动态且易读的姿势，锐利的光影点缀，高质量二维动画剧照",
        negative="照片写实，欧美卡通，三维渲染，水彩模糊感，浑浊色彩，低细节，解剖结构变形，多余手指，文字，标志，水印",
    ),
    "retro-urban-anime": StylePreset(
        key="retro-urban-anime", label="八九十年代都市日漫", category="日式动漫", prod_style="3d",
        prompt="20世纪80至90年代日本都市动漫，复古赛璐璐动画，手绘城市背景，模拟胶片颗粒，成熟的人物比例，时髦复古服饰，夜都市灯光，干净墨线，柔和喷枪高光，戏剧性与优雅兼具的姿态，怀旧电视动漫画面",
        negative="现代数字动漫的光泽感，Q版，三维渲染，照片写实，极度变形，过度可爱，低质量，模糊，文字，标志，水印，对话气泡",
    ),
    "stylish-action-anime": StylePreset(
        key="stylish-action-anime", label="时尚战斗日漫", category="日式动漫", prod_style="3d",
        prompt="时尚感战斗日漫，高挑优雅的人物比例，锐利黑色墨线，高对比度图形化构图，时尚街头服饰，强烈的黑白平衡，灵性能量光环，干净的留白，动态姿势，都市超自然氛围，精致的人物剪影",
        negative="照片写实，三维渲染，可爱Q版风格，柔和水彩，杂乱背景，照搬现有角色，标志，文字，水印，模糊，畸形手部，多余手指",
    ),
    "high-quality-3d-animation": StylePreset(
        key="high-quality-3d-animation", label="高质感3D动画", category="3D动漫", prod_style="3d",
        prompt="高品质长篇动画电影式三维动画，风格化的高质量三维动画，富有表现力的圆润角色设计，讨喜的形状语言，温暖电影光线，丰富的色彩设计，柔和的次表面皮肤散射，细节丰富但友好的环境，精致的动画渲染，清晰的情绪叙事，家庭冒险氛围",
        negative="照片写实，扁平二维绘画，低模模型，恐怖氛围，诡异不自然的脸，粗糙纹理，塑料玩具质感，低质量，模糊，文字，标志，水印",
    ),
    "american-graphic-novel": StylePreset(
        key="american-graphic-novel", label="美漫图像小说", category="2D插画", prod_style="3d",
        prompt="美式图像小说风格，粗重墨线轮廓，强烈的英雄式剪影，半色调网点阴影，戏剧化分格构图，充满动感的动作取景，高对比度电影光线，细节丰富的城市背景，鲜明的色块与强烈点缀色，印刷纸张纹理，富有表现力的面部，充满能量的透视，高级封面插画构图",
        negative="已知超级英雄服装，受版权保护的徽章，照片写实，柔和水彩，模糊，三维渲染，低饱和色彩，对话气泡，字幕，可读文字，标志，水印，解剖结构变形，可爱卡通",
    ),
    "painterly-3d-series": StylePreset(
        key="painterly-3d-series", label="厚涂3D剧集动画", category="3D动漫", prod_style="3d",
        prompt="厚涂三维剧集动画风格，风格化的写实比例，手绘纹理叠加，笔触感明暗塑造，戏剧化轮廓光，粗粝都市奇幻氛围，富有表现力的棱角脸部设计，电影化色彩对比，丰富的材质纹理，情绪化近景构图，高级成人动画质感",
        negative="可爱的合家欢卡通，光滑塑料三维质感，扁平赛璐璐日漫着色，真人照片写实，低模，过度饱和色彩，文字，标志，水印，模糊，照搬现有角色",
    ),
    "dark-fantasy-illustration": StylePreset(
        key="dark-fantasy-illustration", label="暗黑奇幻插画", category="风格实验室", prod_style="3d",
        prompt="暗黑奇幻插画，戏剧化明暗对照，古老遗迹，魔法迷雾，华丽服饰细节，压抑的色彩氛围，绘画笔触，史诗感氛围，神秘逆光，高细节奇幻概念艺术，庄严肃穆的英雄气质",
        negative="可爱卡通，明亮欢快的色彩，现代城市，科幻霓虹，平淡光线，低细节，模糊，文字，标志，水印，照搬现有奇幻角色",
    ),
    "oriental-ink-fantasy": StylePreset(
        key="oriental-ink-fantasy", label="东方水墨奇幻", category="风格实验室", prod_style="3d",
        prompt="东方水墨奇幻插画，流动的水墨晕染，宣纸纹理，优雅的笔墨线条，雾气笼罩的山峦，诗意留白，含蓄的矿物色点缀，古装剪影，空灵氛围，精致典雅的构图",
        negative="西方中世纪奇幻，赛博朋克，光泽三维质感，照片写实，厚重漫画轮廓，过度饱和色彩，低质量，模糊，文字，标志，水印",
    ),
    "claymation-stop-motion": StylePreset(
        key="claymation-stop-motion", label="黏土定格动画", category="风格实验室", prod_style="3d",
        prompt="黏土定格动画微缩风格，手工制作的角色，具有触感的黏土纹理，微型实景布景，柔和棚拍光线，带有魅力的手工瑕疵，浅景深，手工制作的道具，富有童趣的实体动画质感，温馨绘本氛围",
        negative="真人照片写实，光泽塑料三维渲染，扁平二维动漫，硬质塑料玩具感，恐怖娃娃质感，低质量，模糊，文字，标志，水印",
    ),
    # ---- 以下 94 个来自 SHUO Canvas 安装包风格库（webapp/src/domain/visualStyleCatalog.js），11-24 导入
    "retro-atomic-punk": StylePreset(
        key="retro-atomic-punk", label="复古科幻原子朋克", category="真人电影级", prod_style="realistic",
        prompt="真人实拍质感，复古未来主义设计语言，圆润流线造型与精密机械细节；奶油白、薄荷绿和暖橙色搭配，明亮日光与柔和阴影，搪瓷、拉丝金属和玻璃呈现真实反射；构图开阔有序，细腻胶片颗粒与轻微褪色营造乐观奇想",
        negative="卡通，动漫，三维渲染感，霓虹赛博配色，廉价塑料质感，低质量，模糊，水印，标志，文字，字幕",
    ),
    "palace-intrigue-cool": StylePreset(
        key="palace-intrigue-cool", label="宫斗权谋冷峻风格", category="真人电影级", prod_style="realistic",
        prompt="真人电影摄影，低饱和青黑与灰蓝为主，少量暗金和暖色光源点缀；低调侧光刻画面部与空间层次，保留丝织物、木石和金属的细腻纹理；轴线构图、层层框景与人物间距强化秩序和压迫感，神情克制",
        negative="卡通，动漫，三维渲染感，艳丽影楼色调，过度柔焦，夸张表情，低质量，模糊，水印，标志，文字，字幕",
    ),
    "domestic-suspense-cool": StylePreset(
        key="domestic-suspense-cool", label="国产悬疑冷调", category="真人电影级", prod_style="realistic",
        prompt="真人写实悬疑电影质感，低饱和青灰色调，克制冷光与局部暖光形成对比；阴影保留细节，人物肤质、服装与环境材质自然真实；构图强调遮挡、纵深和留白，局部浅景深制造未知感，画面沉静而紧张",
        negative="卡通，动漫，三维渲染感，过度磨皮，艳丽配色，夸张特效，低质量，模糊，水印，标志，文字，字幕",
    ),
    "ancient-romance-soft-light": StylePreset(
        key="ancient-romance-soft-light", label="古偶唯美柔光", category="真人电影级", prod_style="realistic",
        prompt="真人唯美影视摄影，粉白、浅青与温润暖色协调搭配；柔和逆光、轻薄轮廓光与细腻散景塑造通透肤质，保留发丝、织物和饰品纹理；构图舒展，前后景自然分层，气氛温柔浪漫，柔焦仅作用于高光和背景",
        negative="卡通，动漫，三维渲染感，面部失真，泛白过曝与全画面粉色滤镜，低质量，模糊，水印，标志，文字，字幕",
    ),
    "japanese-youth-film": StylePreset(
        key="japanese-youth-film", label="日式青春胶片", category="真人电影级", prod_style="realistic",
        prompt="真人青春电影摄影，清淡青绿与柔暖肤色，明亮自然光、轻微高光晕染和细小胶片颗粒；衣料与日常环境保留真实触感，构图留出空气感和适度负空间，人物姿态自然，呈现清新、怀旧与微妙情绪",
        negative="卡通，动漫，三维渲染感，高饱和糖果色，商业广告式磨皮，过强锐化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "japanese-natural-life": StylePreset(
        key="japanese-natural-life", label="日式生活自然", category="真人电影级", prod_style="realistic",
        prompt="真人生活流摄影，米白、木色和低饱和绿色，窗光与环境漫射光柔和均匀；真实皮肤、棉麻、木材和陶器呈现朴素细节，平视构图、稳定空间关系和适度景深保留生活痕迹，气氛安静松弛",
        negative="卡通，动漫，三维渲染感，戏剧性追光，刻意豪华布景，过重胶片滤镜，低质量，模糊，水印，标志，文字，字幕",
    ),
    "japanese-showa-film": StylePreset(
        key="japanese-showa-film", label="日式昭和电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人日式怀旧电影摄影，以昭和后期彩色胶片观感为视觉参考，暖米黄、褪色橄榄绿与柔和棕红协调；温润钨丝灯和自然窗光，适度胶片颗粒、柔和高光晕染与中等反差，暗部保留层次；皮肤、棉布、木材与玻璃呈现真实使用质感，平视构图和较深景深营造朴素含蓄的生活气息",
        negative="卡通，动漫，三维渲染感，重度泛黄，做旧刮痕，现代霓虹，擅自添加年代道具，低质量，模糊，水印，标志，文字，字幕",
    ),
    "korean-urban-soft-light": StylePreset(
        key="korean-urban-soft-light", label="韩剧都市柔光", category="真人电影级", prod_style="realistic",
        prompt="真人都市剧摄影，干净的米白、浅灰与柔暖肤色，柔和主光搭配自然逆光和轻盈散景；皮肤细腻但保留纹理，服装与室内材质精致真实，人物关系构图清晰、空间明亮通透，营造亲密与温柔感",
        negative="卡通，动漫，三维渲染感，网红滤镜，塑料肤质，高光大面积溢出，低质量，模糊，水印，标志，文字，字幕",
    ),
    "domestic-urban-realism": StylePreset(
        key="domestic-urban-realism", label="国产都市写实", category="真人电影级", prod_style="realistic",
        prompt="真人现实题材摄影，中性低饱和色彩与自然肤色，按环境呈现窗光、室内灯光与日夜差异；保留衣物褶皱、家具磨损和生活杂物的真实层次，平视视角与适度景深突出人物关系，画面朴实可信",
        negative="卡通，动漫，三维渲染感，奢华广告感，统一冷蓝滤镜，过度美化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "wuxia-realistic-cinematography": StylePreset(
        key="wuxia-realistic-cinematography", label="武侠江湖写实摄影风格", category="真人电影级", prod_style="realistic",
        prompt="真人实景电影摄影，沉稳的墨绿、灰褐与自然暖光；侧逆光和薄雾呈现山水空间层次，皮肤、布料、木石与兵器材质真实，远景突出环境尺度、近景保留动作姿态与力量感，气氛苍茫克制",
        negative="卡通，动漫，三维渲染感，玄幻光效，漂浮饰物，游戏角色质感，低质量，模糊，水印，标志，文字，字幕",
    ),
    "nineties-realistic-film": StylePreset(
        key="nineties-realistic-film", label="90年代写实电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人纪实电影摄影，略褪色的灰绿、土黄与暖肤色，中等反差、自然光和细腻胶片颗粒；保留皮肤与物件使用痕迹，平视构图和较深景深呈现人物与环境关系，画面朴素、含蓄且有生活重量",
        negative="卡通，动漫，三维渲染感，数码锐化，刻意泛黄做旧，时尚广告式照明，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-narrative-film": StylePreset(
        key="retro-narrative-film", label="复古叙事电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人叙事电影摄影，浓郁而克制的棕褐、暗绿与暖金色；窗光和局部灯光塑造明暗层次，细腻颗粒、柔和高光与真实织物木材质感，前景框景和人物视线形成叙事重心，气氛内敛沉静",
        negative="卡通，动漫，三维渲染感，统一怀旧黄滤镜，过黑阴影，无关复古物件，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-classic-hollywood": StylePreset(
        key="american-classic-hollywood", label="美式复古好莱坞", category="真人电影级", prod_style="realistic",
        prompt="真人经典电影摄影，饱满但不过艳的深红、墨绿和香槟金；精致主光、轮廓光与层次分明的柔影突出人物，丝缎、皮革和金属保留优雅光泽；构图严谨，人物姿态与空间调度清晰，呈现华丽而庄重的戏剧感",
        negative="卡通，动漫，三维渲染感，现代商业大片的重度蓝橙调色，廉价舞台追光，低质量，模糊，水印，标志，文字，字幕",
    ),
    "neon-cyber-cinema": StylePreset(
        key="neon-cyber-cinema", label="霓虹赛博电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人科幻电影摄影，深蓝青色基底与品红、红色霓虹形成局部对照；有来源的发光与真实反射照亮人物，金属、玻璃和潮湿表面呈现精细质感，空间层叠、光影切割与浅景深营造疏离和未来感",
        negative="卡通，动漫，三维渲染感，满屏荧光，无意义发光线条与塑料游戏质感，低质量，模糊，水印，标志，文字，字幕",
    ),
    "nineties-chinese-rural-film": StylePreset(
        key="nineties-chinese-rural-film", label="90年代中国农村电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人乡土纪实摄影，土黄、灰褐与低饱和草绿，质朴日光和室内昏暖环境光；粗布、木材、土石与皮肤呈现自然纹理，细腻胶片颗粒、宽松构图和较深景深保留生活空间，气氛厚重而平实",
        negative="卡通，动漫，三维渲染感，美化成田园广告，浓重橙黄滤镜，刻意贫困符号，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-warm-blue-glow": StylePreset(
        key="chinese-warm-blue-glow", label="中式暖调蓝辉风格", category="真人电影级", prod_style="realistic",
        prompt="真人东方幻想电影摄影，琥珀暖光与清透月蓝光形成冷暖层次；柔和辉光只围绕实际光源，木石、织物与金属保留真实细节，前景、人物和远景渐次分层，构图含蓄留白，呈现温润而幽静的诗意",
        negative="卡通，动漫，三维渲染感，过量蓝色光晕，全景发光，游戏特效堆叠，低质量，模糊，水印，标志，文字，字幕",
    ),
    "old-industrial-cinema": StylePreset(
        key="old-industrial-cinema", label="老式工业影视风格", category="真人电影级", prod_style="realistic",
        prompt="真人复古工业电影摄影，烟灰、锈褐与暗黄，局部钨丝灯暖光和斜射窗光形成厚重明暗；金属磨损、油渍、粗糙织物与空气微尘真实可见，纵深构图强调机械结构和劳动痕迹，适量胶片颗粒",
        negative="卡通，动漫，三维渲染感，洁净科幻表面，夸张锈蚀，满屏蒸汽，低质量，模糊，水印，标志，文字，字幕",
    ),
    "japanese-black-white-film": StylePreset(
        key="japanese-black-white-film", label="日本黑白胶片摄影风格", category="真人电影级", prod_style="realistic",
        prompt="真人黑白胶片摄影，细腻灰阶、中等反差与柔和自然光，深黑和亮白均保留纹理；人物、木石和织物以明度与质感区分，平视构图、几何框景和安静留白强调人物与空间关系，呈现克制诗意",
        negative="卡通，动漫，三维渲染感，彩色残留，灰阶扁平，粗重脏点，低质量，模糊，水印，标志，文字，字幕",
    ),
    "korean-cool-minimal-film": StylePreset(
        key="korean-cool-minimal-film", label="韩国冷淡风电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人极简电影摄影，灰白、冷青与淡肤色，均匀漫射光和低饱和中低反差；皮肤及室内材质真实而克制，几何构图、空旷留白与人物距离制造疏离感，画面冷静清洁",
        negative="卡通，动漫，三维渲染感，浓烈霓虹，浪漫柔光，过度压暗，低质量，模糊，水印，标志，文字，字幕",
    ),
    "wilderness-film": StylePreset(
        key="wilderness-film", label="荒野电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人自然环境电影摄影，岩褐、沙金与低饱和天空色，按时段呈现真实日光与硬朗阴影；风化岩石、尘土、皮革和衣料具有粗粝触感，广阔空间与小比例人物形成尺度对照，近景仍保留面部细节，气氛苍茫孤寂",
        negative="卡通，动漫，三维渲染感，旅游明信片色彩，过度锐化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "orange-yellow-film": StylePreset(
        key="orange-yellow-film", label="橙黄色电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人暖调电影摄影，以琥珀橙、赭黄与温暖肤色为主，柔和高光与较深阴影建立层次；皮肤、衣料和环境保持真实纹理，暖色主光与中性暗部平衡，构图简洁、主体突出，呈现炽热或怀旧气氛",
        negative="卡通，动漫，三维渲染感，全画面黄色覆盖，肤色发橙，高光烧白，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-war-film": StylePreset(
        key="retro-war-film", label="复古战争电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人历史题材电影摄影，军绿、泥褐与铅灰，低饱和色彩、粗粝胶片颗粒和自然硬光；布料、金属、泥土与磨损痕迹真实，纵深构图突出环境压力与人物处境，灰暗但主体可辨，呈现沉重纪实感",
        negative="卡通，动漫，三维渲染感，英雄海报式追光，游戏特效，擅自增加战斗或伤亡，低质量，模糊，水印，标志，文字，字幕",
    ),
    "horror-film": StylePreset(
        key="horror-film", label="恐怖电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人恐怖电影摄影，低饱和墨绿、冷灰与暗褐，有来源的微弱灯光和大片但有细节的暗部；皮肤、墙面与织物呈现真实质感，门框式遮挡、负空间和深处暗影形成不安，主体轮廓与神情可辨",
        negative="卡通，动漫，三维渲染感，无依据的血腥，怪物，扭曲人脸，全黑画面，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-film-cinematography": StylePreset(
        key="retro-film-cinematography", label="复古电影摄影风格", category="真人电影级", prod_style="realistic",
        prompt="真人胶片摄影质感，柔和暖中性色、细密颗粒与轻微高光晕染；温和反差、自然肤色和真实材质反射，经典平衡构图与前后景分层，呈现清晰而不过锐的光学镜头感，气氛沉稳有年代韵味",
        negative="卡通，动漫，三维渲染感，刮痕脏污叠层，严重色偏，虚假老照片边框，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-retro-weird-cinema": StylePreset(
        key="american-retro-weird-cinema", label="美式复古怪异影视风格", category="真人电影级", prod_style="realistic",
        prompt="真人怪诞电影摄影，浓郁暗红、墨绿与暖黄，局部硬光和不对称阴影塑造戏剧层次；皮肤、丝绒、木材与玻璃质感真实，略带失衡的构图、过于规整的空间和人物距离营造异样感，细腻胶片颗粒",
        negative="卡通，动漫，三维渲染感，夸张怪物，肢体畸变，随意改变现实规则，低质量，模糊，水印，标志，文字，字幕",
    ),
    "absurd-high-key-white-film": StylePreset(
        key="absurd-high-key-white-film", label="荒诞高调白色色调电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人高调电影摄影，白、象牙色与极浅灰主导，宽大柔光和微弱阴影保留白色物体层次；肤色自然，光滑与粗糙材质通过细节区分，秩序严整的构图与空旷留白营造洁净而陌生的荒诞感",
        negative="卡通，动漫，三维渲染感，大面积过曝，人物融入背景，无依据的超现实物件，低质量，模糊，水印，标志，文字，字幕",
    ),
    "high-quality-animation-render": StylePreset(
        key="high-quality-animation-render", label="高品质动画渲染风格", category="3D动漫", prod_style="3d",
        prompt="精致三维动画电影画面，造型适度概括、比例统一，丰富而协调的色彩与自然肤色；柔和全局光、细腻轮廓光和有层次的阴影，发丝、织物与环境材质具有可信体积，构图突出表情与情绪",
        negative="真人照片混入，僵硬表情，廉价塑料高光，低质量，模糊，水印，标志，文字，字幕",
    ),
    "stylized-3d-render": StylePreset(
        key="stylized-3d-render", label="3D风格化渲染", category="3D动漫", prod_style="3d",
        prompt="风格化三维画面，以清晰轮廓、简化几何和适度夸张比例建立统一造型；有限主色与明确冷暖关系，柔和面光和干净体积阴影，材质保留重点纹理、减少微小噪点，构图强调形状节奏和主体辨识度",
        negative="照片写实细节，杂乱贴图，互不一致的造型，低质量，模糊，水印，标志，文字，字幕",
    ),
    "blue-orange-cinema": StylePreset(
        key="blue-orange-cinema", label="蓝橙色调影视风格", category="真人电影级", prod_style="realistic",
        prompt="真人电影摄影，冷蓝青暗部与暖橙主光形成互补，肤色维持自然、饱和度克制；方向明确的光源、柔和高光滚降与真实材质反射，人物和背景通过冷暖及明度分离，构图层次清晰，气氛鲜明而稳重",
        negative="卡通，动漫，三维渲染感，橙色人脸，全景青蓝覆盖，无来源彩光，低质量，模糊，水印，标志，文字，字幕",
    ),
    "industrial-film": StylePreset(
        key="industrial-film", label="工业电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人工业题材电影摄影，钢灰、冷蓝与中性肤色，硬朗方向光搭配环境漫射光；金属、混凝土和玻璃呈现真实粗糙度与反射，重复线条、对称结构和深远透视强调体量与秩序，空间厚重、主体清晰",
        negative="卡通，动漫，三维渲染感，过度做旧，满屏烟尘，霓虹科幻化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-economic-boom": StylePreset(
        key="american-economic-boom", label="美式经济上行风格", category="真人电影级", prod_style="realistic",
        prompt="真人繁荣时代影视质感，奶油白、暖金、酒红与清透蓝色协调，明亮柔光和精致轮廓光；皮革、玻璃、织物与金属呈现克制光泽，构图开阔有序、人物姿态舒展，细腻胶片颗粒营造乐观自信的视觉气质",
        negative="卡通，动漫，三维渲染感，奢侈品广告堆砌，金色滤镜，擅自改变角色财富身份，低质量，模糊，水印，标志，文字，字幕",
    ),
    "nineties-hong-kong-film": StylePreset(
        key="nineties-hong-kong-film", label="90年代港片风格", category="真人电影级", prod_style="realistic",
        prompt="真人港式胶片电影摄影，浓郁红绿、暖黄灯光与冷色暗部形成鲜明对照；真实肤质、环境反射和细密颗粒，适量高光晕染，紧凑框景与多层纵深突出人物关系，呈现鲜活而粗粝的城市气息",
        negative="卡通，动漫，三维渲染感，过量霓虹，数码过锐，统一黄色怀旧滤镜，低质量，模糊，水印，标志，文字，字幕",
    ),
    "technology-film": StylePreset(
        key="technology-film", label="科技感电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人科技电影摄影，冷白、银灰与低饱和蓝色，干净定向光和清晰但柔和的镜面反射；金属、玻璃与高精度表面细节可信，几何构图、明确透视和明暗分层体现精密与理性，肤色自然",
        negative="卡通，动漫，三维渲染感，满屏发光线路，虚构界面文字，把所有道具改成未来设备，低质量，模糊，水印，标志，文字，字幕",
    ),
    "suspense-film": StylePreset(
        key="suspense-film", label="悬疑电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人悬疑电影摄影，克制中性色与局部暖色，方向性侧光、明暗分割和有细节的阴影；皮肤与环境材质真实，前景遮挡、画外留白和层叠框景引导视线，关键主体清晰、背景信息有所保留，气氛紧张含蓄",
        negative="卡通，动漫，三维渲染感，固定冷蓝滤镜，恐怖怪物，刻意血腥，低质量，模糊，水印，标志，文字，字幕",
    ),
    "greek-myth-film": StylePreset(
        key="greek-myth-film", label="希腊神话电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人史诗电影摄影，象牙白、石灰色、古金与海蓝，宏阔自然光和有力度的雕塑式侧光；石材、金属、皮革与织物具有厚重真实质感，庄严构图和人物环境尺度对比体现神话般气势",
        negative="卡通，动漫，三维渲染感，游戏盔甲质感，滥用神光，擅自给人物增加神祇身份或神话道具，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-retro-cinema": StylePreset(
        key="american-retro-cinema", label="美式复古影视风格", category="真人电影级", prod_style="realistic",
        prompt="真人复古生活题材摄影，暖棕、暗红与略褪色的青绿，钨丝灯暖光和自然窗光平衡；柔和镜头质感、细密胶片颗粒，真实肤质与物件使用痕迹，平衡构图强调人与生活空间，气氛温厚怀旧",
        negative="卡通，动漫，三维渲染感，豪华好莱坞舞台感，浓重黄滤镜，额外添加年代符号，低质量，模糊，水印，标志，文字，字幕",
    ),
    "hollywood-black-white-film": StylePreset(
        key="hollywood-black-white-film", label="好莱坞黑白电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人黑白经典电影摄影，浓黑、亮白和丰富灰阶，戏剧性主光与轮廓光塑造立体人物；皮肤、丝缎、金属和玻璃通过高光及纹理区分，几何阴影、对角线和前景框景形成紧凑叙事构图，细腻胶片颗粒",
        negative="卡通，动漫，三维渲染感，残留彩色，死黑暗部，灰阶平淡，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-cartoon-miniature": StylePreset(
        key="3d-cartoon-miniature", label="3D卡通微缩景观", category="3D动漫", prod_style="3d",
        prompt="三维微缩模型画面，圆润概括造型与统一小比例尺度，清新协调的色彩；柔和棚光、细腻接触阴影和哑光树脂木纸质感，略高视点与适度移轴景深营造可触摸的模型感，主体细节清晰",
        negative="真实航拍感，强烈虚化，真人照片，真人演员，低质量，模糊，水印，标志，文字，字幕",
    ),
    "western-3d-cartoon-painting": StylePreset(
        key="western-3d-cartoon-painting", label="3D西方卡通风格的绘制", category="3D动漫", prod_style="3d",
        prompt="三维体积与手绘表面结合的卡通画面，形体圆润、轮廓鲜明、比例适度夸张；暖色主调与清晰色块关系，柔和定向光，材质呈现手绘纹理和少量笔触，构图简洁、表情自然生动",
        negative="纯照片质感，过度光滑表面，二维三维媒介混杂，低质量，模糊，水印，标志，文字，字幕",
    ),
    "western-stylized-3d": StylePreset(
        key="western-stylized-3d", label="欧美风格化3D渲染", category="3D动漫", prod_style="3d",
        prompt="风格化三维影视画面，鲜明轮廓、块面转折与富于个性的比例，控制饱和度的互补配色；有力度的主光、轮廓光与体积阴影，粗糙度和材质分区清晰，构图强调动态形状与视线重心",
        negative="写实人脸配卡通身体，杂乱纹理，廉价玩具高光，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-digital-sculpture": StylePreset(
        key="3d-digital-sculpture", label="3D数字雕刻风格", category="3D动漫", prod_style="3d",
        prompt="三维数字雕塑质感，准确形体结构、清晰体块和有节制的雕刻细节；石灰、青铜或中性单色按对象选择并统一，柔和侧光与接触阴影突出浮雕层次，稳定构图展示轮廓和体积",
        negative="多种材质随意拼接，表面噪点，让人物无依据地变成雕像道具，低质量，模糊，水印，标志，文字，字幕",
    ),
    "anime-concept-art": StylePreset(
        key="anime-concept-art", label="二次元概念艺术风格", category="2D插画", prod_style="3d",
        prompt="二维动漫概念绘画，清晰线稿、概括色块与细腻局部绘制结合，协调冷暖配色；以绘画明暗和少量边缘光塑造空间，服装与道具细节集中在视觉重点，轮廓干净、构图富于叙事层次",
        negative="照片质感，三维渲染感，三维塑料光泽，照片拼贴，无意义装饰堆砌，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-3d-hd-render": StylePreset(
        key="chinese-3d-hd-render", label="3D国风高清渲染风格", category="3D动漫", prod_style="3d",
        prompt="精致国风三维画面，东方审美的流畅轮廓、温润面部和克制造型；青绿、米白与淡金协调搭配，柔和自然光与细腻阴影，发丝、丝织、玉石和木材保留真实纹理，构图雅致留白、层次清楚",
        negative="过浓妆面，金属塑料化，无关仙侠装饰，低质量，模糊，水印，标志，文字，字幕",
    ),
    "purple-tone-film": StylePreset(
        key="purple-tone-film", label="紫色色调电影风格", category="真人电影级", prod_style="realistic",
        prompt="真人电影摄影，以深紫、灰紫与低饱和蓝色建立背景色调，少量暖色平衡肤色；柔和侧光和局部轮廓光分离主体，材质反射自然，层次构图与细腻散景营造神秘梦幻感",
        negative="卡通，动漫，三维渲染感，紫色覆盖人脸，满屏荧光，无来源的发光特效，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-3d-cartoon-game-art": StylePreset(
        key="american-3d-cartoon-game-art", label="3D美式卡通游戏美术", category="3D动漫", prod_style="3d",
        prompt="三维卡通游戏美术画面，夸张但一致的比例、强烈剪影与简洁体块，鲜明主色和功能清晰的配色分区；干净主光、轮廓光与手绘质感纹理，材质概括且体积可信，构图突出人物及道具辨识度",
        negative="游戏界面，属性文字，复杂写实噪点，无关装备，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-blind-box-paint": StylePreset(
        key="3d-blind-box-paint", label="3D盲盒涂装风", category="3D动漫", prod_style="3d",
        prompt="三维潮玩模型质感，圆润紧凑形体与统一夸张比例，清爽配色和边界整洁的涂装色块；柔和棚光、哑光树脂与局部亮面细节，接触阴影明确，简洁构图突出轮廓及表情",
        negative="包装盒，商业标识，过强塑料反光，擅自幼化角色年龄，低质量，模糊，水印，标志，文字，字幕",
    ),
    "anime-2d-on-3d": StylePreset(
        key="anime-2d-on-3d", label="动漫二渲二风格", category="3D动漫", prod_style="3d",
        prompt="三维形体呈现二维动漫观感，干净描边、平涂色块与分级赛璐璐阴影；协调动漫配色，以明确光向和少量高光表现体积，材质通过色块及线条区分，透视稳定、构图具有动画镜头感",
        negative="照片纹理，渐变塑料光泽，线条粗细失控，低质量，模糊，水印，标志，文字，字幕",
    ),
    "surreal-3d-render": StylePreset(
        key="surreal-3d-render", label="超现实3D渲染风格", category="3D动漫", prod_style="3d",
        prompt="三维超现实画面，形体与材质渲染精确，柔和粉彩或冷暖对照形成陌生感；真实反射、折射和细腻阴影，空旷构图与特别的空间比例营造梦境气氛，视觉重心清晰，超现实变形仅用于剧本明确允许的对象",
        negative="随机添物，人物肢体畸变，破坏既定空间关系，低质量，模糊，水印，标志，文字，字幕",
    ),
    "ue5-realistic-render": StylePreset(
        key="ue5-realistic-render", label="UE5写实渲染", category="3D动漫", prod_style="3d",
        prompt="写实三维电影画面，真实尺度、准确透视和丰富而克制的环境细节；自然色彩、可信全局光、柔和反射与空气透视，皮肤、金属、织物及石材呈现细腻粗糙度差异，电影式前后景分层",
        negative="真人实拍照片感，过锐贴图，假亮高光，游戏界面，僵硬蜡像肤质，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-3d-cinematic-render": StylePreset(
        key="chinese-3d-cinematic-render", label="国风3D高清渲染风格", category="3D动漫", prod_style="3d",
        prompt="国风三维电影画面，形体精细、姿态舒展，沉稳青黛与温暖金色形成对照；层次主光、柔和逆光和适度空气透视，发丝、织物、木石与饰品材质真实，宏阔空间和含蓄留白结合，呈现庄重诗意",
        negative="满屏仙光，过度装饰，把普通场景改成神话世界，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-cartoon-render": StylePreset(
        key="3d-cartoon-render", label="3D卡通渲染风格", category="3D动漫", prod_style="3d",
        prompt="三维卡通画面，简洁圆润体块、清晰轮廓与一致比例，明快但协调的色彩；柔和主光和清楚体积阴影，材质以干净色面和少量细节区分，构图突出表情与动作，气氛轻松易读",
        negative="真实照片肤质，过量纹理，强烈镜面反光，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-cartoon-3d-render": StylePreset(
        key="american-cartoon-3d-render", label="美国卡通3D渲染风格", category="3D动漫", prod_style="3d",
        prompt="美式三维卡通影视画面，鲜明面部结构、适度夸张表情与富有个性的剪影；温暖主色搭配清爽辅助色，柔和主光与清晰轮廓光，细腻但概括的皮肤、毛发和织物质感，构图强调人物互动与喜剧情绪",
        negative="僵硬笑容，写实照片混入，夸张比例损害角色辨识度，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-thick-paint": StylePreset(
        key="3d-thick-paint", label="3D厚涂风格", category="3D动漫", prod_style="3d",
        prompt="三维体积结合厚涂绘画表面，明显块面转折、丰富笔触与重点细节；沉稳而有层次的冷暖配色，绘画式主光和厚重阴影，材质通过笔触方向及色面表现，构图强调形体与情绪重心",
        negative="光滑塑料感，照片纹理，笔触噪点遮住面部，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-pbr-realism": StylePreset(
        key="3d-pbr-realism", label="3D真实感PBR渲染风格", category="3D动漫", prod_style="3d",
        prompt="真实感三维画面，准确比例和可信物理材质，色彩自然中性；皮肤、金属、玻璃、织物的粗糙度、反射与透光符合材质特征，光源明确、全局光和接触阴影自然，构图及景深服从对象展示",
        negative="真人实拍照片感，所有表面一样发亮，过锐纹理，悬浮阴影，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-game-render": StylePreset(
        key="3d-game-render", label="3D游戏渲染风格", category="3D动漫", prod_style="3d",
        prompt="精致三维游戏过场画面，清楚的角色剪影、结构可信的环境和有节制的细节密度；协调冷暖色、方向明确的主光和轮廓光，材质区分清晰，透视稳定、构图重心明确，呈现沉浸式空间感",
        negative="游戏界面，数值文字，过重锐化，背景细节压过主体，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-simple-cartoon-character": StylePreset(
        key="3d-simple-cartoon-character", label="3D人物（简约卡通风）", category="3D动漫", prod_style="3d",
        prompt="简约三维卡通视觉，圆润几何形体、精简五官与稳定比例，柔和低饱和配色；宽大柔光、轻微接触阴影与哑光材质，衣物和物件保留必要轮廓及色块，构图干净、主体清晰",
        negative="复杂毛发，写实皮肤纹理，多余装饰，把角色全部幼儿化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-cartoon-animation": StylePreset(
        key="3d-cartoon-animation", label="3D卡通动画风格", category="3D动漫", prod_style="3d",
        prompt="三维卡通动画镜头质感，连贯统一的造型、自然表情和有弹性的姿态；明快协调色彩，柔和体积光和层次阴影，简化但可信的材质，镜头构图强调动作方向、人物关系与空间连续性",
        negative="模型僵硬，夸张动作破坏原意，写实卡通风格混用，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-game-concept-art": StylePreset(
        key="american-game-concept-art", label="美国游戏概念艺术风格", category="2D插画", prod_style="3d",
        prompt="二维游戏概念绘画，扎实形体、强烈剪影与有重点的厚涂细节，沉稳底色和局部高饱和强调色；戏剧性绘画光影、材质块面与空气透视表现空间，构图突出力量感和叙事重心",
        negative="照片质感，三维渲染感，照片拼贴接缝，游戏界面，擅自增加武器或盔甲，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-y2k-fantasy": StylePreset(
        key="retro-y2k-fantasy", label="复古Y2K奇幻风格", category="2D插画", prod_style="3d",
        prompt="二维复古数字幻想插画，流畅轮廓、轻盈几何形状与细腻渐变，冰蓝、银紫与糖果粉协调搭配；珍珠高光、透明层次和少量闪耀点表现材质，构图具有漂浮感与空间节奏",
        negative="照片质感，三维渲染感，文字贴纸，满屏闪光，无依据的角色装饰或梦幻道具，低质量，模糊，水印，标志，文字，字幕",
    ),
    "japanese-flat-illustration": StylePreset(
        key="japanese-flat-illustration", label="日系平涂插画风格", category="2D插画", prod_style="3d",
        prompt="二维日系平涂插画，细致干净线条、清楚色块和少量分级阴影，清淡协调的低饱和配色；服装及道具通过轮廓与局部纹理表现，光影简洁、留白舒适，构图注重人物姿态和日常情绪",
        negative="照片质感，三维渲染感，三维体积渲染，厚重渐变，杂乱装饰，低质量，模糊，水印，标志，文字，字幕",
    ),
    "vaporwave-illustration": StylePreset(
        key="vaporwave-illustration", label="插画蒸汽波风格", category="2D插画", prod_style="3d",
        prompt="二维蒸汽波数字插画，粉紫、青蓝与柔和橙色渐变，简洁几何轮廓与复古数码肌理；柔亮边缘、有限高光和层叠平面形成梦幻空间，构图空旷且有图形节奏",
        negative="照片质感，三维渲染感，过量噪点，额外文字，无依据的雕像或霓虹网格，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-fantasy-rpg": StylePreset(
        key="3d-fantasy-rpg", label="3D魔幻角色扮演游戏", category="3D动漫", prod_style="3d",
        prompt="三维幻想游戏过场质感，清晰角色剪影和精细但有层级的形体，沉稳宝石色与土石色搭配；戏剧性主光、柔和轮廓光和空气透视，皮革、织物、金属与石材真实，构图突出人物和环境尺度",
        negative="游戏界面，装备堆叠，擅自增加魔法，怪物或种族设定，低质量，模糊，水印，标志，文字，字幕",
    ),
    "cyberpunk-digital-illustration": StylePreset(
        key="cyberpunk-digital-illustration", label="赛博朋克数字插画风格", category="2D插画", prod_style="3d",
        prompt="二维科幻数字绘画，锐利线条、清晰明暗块面与层叠空间，深蓝青底色搭配局部品红霓虹；发光与反射以绘画方式表现，金属玻璃纹理有节制，透视构图强调纵深和紧张感",
        negative="照片质感，三维渲染感，真人照片感，满屏荧光，杂乱标牌文字，额外机械改造，低质量，模糊，水印，标志，文字，字幕",
    ),
    "game-concept-art": StylePreset(
        key="game-concept-art", label="游戏概念艺术风格", category="2D插画", prod_style="3d",
        prompt="二维概念设计绘画，明确剪影、合理结构与重点精绘区域，限制主色数量并以局部亮色引导视线；清楚绘画光向、材质区分和空气透视，构图突出场景空间或对象结构，细节密度有主次",
        negative="照片质感，三维渲染感，照片拼贴，游戏界面，草稿标注，无关装备，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-anime": StylePreset(
        key="chinese-anime", label="国漫二次元常用风格", category="2D插画", prod_style="3d",
        prompt="二维国漫画面，流畅细线、清晰平涂与细腻局部渐变，协调青绿暖金和自然肤色；赛璐璐阴影与适量边缘光，服装、发丝和环境采用统一绘画语言，人物比例与表情克制，构图含蓄有层次",
        negative="照片质感，三维渲染感，三维塑料感，过量发光，擅自改成古装仙侠，低质量，模糊，水印，标志，文字，字幕",
    ),
    "clay-animation": StylePreset(
        key="clay-animation", label="粘土动画风格", category="3D动漫", prod_style="3d",
        prompt="三维手工粘土动画质感，柔软圆润形体、细微指压痕和手工边缘，温润低饱和色彩；柔和棚光、真实接触阴影和哑光粘土表面，场景与道具保持一致手作尺度，构图清晰有趣",
        negative="光滑塑料，照片肤质，过度粗糙纹理，低质量，模糊，水印，标志，文字，字幕",
    ),
    "enhanced-3d-cartoon-render": StylePreset(
        key="enhanced-3d-cartoon-render", label="3D加强版卡通渲染风格", category="3D动漫", prod_style="3d",
        prompt="细节丰富的三维卡通画面，保留鲜明轮廓和概括比例，加强表情、发丝及重点材质细节；鲜活但协调的配色，柔和全局光、层次轮廓光和可信接触阴影，构图明确、体积扎实",
        negative="把卡通推成真人写实，复杂纹理抢眼，高光过亮，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-3d-fantasy-animation": StylePreset(
        key="chinese-3d-fantasy-animation", label="3D中国奇幻动画", category="3D动漫", prod_style="3d",
        prompt="东方幻想三维动画画面，流畅形体、精致面部与富于韵律的造型，青黛、暖金和绛红协调；柔和主光、适量体积光与空气透视，织物、木石和饰品材质细腻，构图宏阔而有留白",
        negative="特效淹没主体，擅自增加法术，神兽或奇幻身份，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-glossy-latex": StylePreset(
        key="3d-glossy-latex", label="3D光泽乳胶渲染风格", category="3D动漫", prod_style="3d",
        prompt="三维光泽乳胶材质语言，圆润连续曲面与干净轮廓，统一柔和色彩；宽幅柔光形成平滑高光带、柔和环境反射和清晰接触阴影，构图简洁突出形体，光泽仅表现表面质感",
        negative="过曝镜面，黏腻细节，擅自改变衣物款式或覆盖人物面部特征，低质量，模糊，水印，标志，文字，字幕",
    ),
    "3d-jelly-plastic": StylePreset(
        key="3d-jelly-plastic", label="3D果冻状塑料风格", category="3D动漫", prod_style="3d",
        prompt="三维半透明软塑料视觉，饱满圆润形体、果冻般透光与柔和折射，清透糖果色相互协调；背光与宽大柔光突出边缘厚度，阴影轻盈而真实，构图干净、轮廓可辨",
        negative="所有对象完全透明，强烈色散，人物五官被折射扭曲，低质量，模糊，水印，标志，文字，字幕",
    ),
    "surreal-melting-dream": StylePreset(
        key="surreal-melting-dream", label="达利风格", category="2D插画", prod_style="3d",
        prompt="二维超现实主义绘画，精细写实笔法结合梦境般空间，赭黄、沙褐与深蓝形成对照；清晰定向光、细腻渐变和修长阴影，材质细节丰富，空旷构图呈现静谧陌生感，软化或融化仅用于剧本允许的对象",
        negative="照片质感，三维渲染感，复刻具体作品，额外象征物，改变人物形体，低质量，模糊，水印，标志，文字，字幕",
    ),
    "stop-motion-animation": StylePreset(
        key="stop-motion-animation", label="定格动画风格", category="3D动漫", prod_style="3d",
        prompt="实体模型定格动画质感，手工制作的形体、轻微不规则边缘与统一尺度，克制温暖配色；真实棚光、柔和接触阴影，布料、木纸、树脂等材质按对象区分，构图稳定、空间像可触摸的布景",
        negative="真人照片，真人演员，照片级真实皮肤，过分光滑数码表面，刻意模糊，低质量，模糊，水印，标志，文字，字幕",
    ),
    "black-white-ink": StylePreset(
        key="black-white-ink", label="黑白水墨风格", category="2D插画", prod_style="3d",
        prompt="二维黑白水墨画面，以浓淡墨色、纸白和干湿笔触表现形体；墨色晕染与飞白纹理自然，明暗依靠墨层和留白，近实远虚形成空间，构图简练、主体笔势清楚，气氛沉静有力量",
        negative="照片质感，三维渲染感，彩色混入，照片阴影，墨团遮住五官或动作，低质量，模糊，水印，标志，文字，字幕",
    ),
    "western-3d-cartoon": StylePreset(
        key="western-3d-cartoon", label="3D西方卡通风格", category="3D动漫", prod_style="3d",
        prompt="西方卡通三维视觉，圆润大块面、醒目轮廓和有节制的夸张比例，明快色块与自然肤色；柔和主光、干净阴影和简化材质，构图注重姿态、表情与空间可读性，整体轻快亲切",
        negative="复杂写实纹理，僵硬模型表情，无关儿童玩具元素，低质量，模糊，水印，标志，文字，字幕",
    ),
    "high-definition-3d-realism": StylePreset(
        key="high-definition-3d-realism", label="高清3D真实渲染风格", category="3D动漫", prod_style="3d",
        prompt="高精度写实三维视觉，真实比例、准确结构与自然色彩；光源、反射、折射和接触阴影可信，皮肤、发丝、织物及环境表面细节清晰而不过锐，景深与构图突出主体及材质层次",
        negative="真人实拍照片感，蜡像皮肤，纹理噪点，镜面泛滥，过度虚化，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-comic-animation": StylePreset(
        key="american-comic-animation", label="美国漫画动画插画风格", category="2D插画", prod_style="3d",
        prompt="二维美式漫画动画画面，富有力度的轮廓线、鲜明平涂色块与适量网点纹理，饱满而协调的对比色；图形化高光和大块阴影塑造形体，对角线与透视构图强调动作和情绪",
        negative="照片质感，三维渲染感，真人照片感，三维塑料光泽，对白框，无关拟声文字，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-textured-psychedelic": StylePreset(
        key="retro-textured-psychedelic", label="复古肌理迷幻插画风格", category="2D插画", prod_style="3d",
        prompt="二维复古迷幻绘画，流动曲线、平面色块与纸张印刷颗粒，赭橙、紫红和青绿形成有节奏的配色；以图形层叠和色彩对比塑造空间，轮廓清晰、纹理有节制，构图富于装饰节奏",
        negative="照片质感，三维渲染感，噪点遮住主体，额外幻觉物件，人物五官扭曲，低质量，模糊，水印，标志，文字，字幕",
    ),
    "childrens-crayon": StylePreset(
        key="childrens-crayon", label="儿童蜡笔手绘插画风格", category="2D插画", prod_style="3d",
        prompt="二维蜡笔手绘画面，质朴不规则线条、简洁形体和鲜活但协调的色彩；纸张纹理、蜡笔颗粒与叠色擦痕自然可见，阴影简化为色块，构图直观温暖、人物身份清晰",
        negative="照片质感，三维渲染感，数码光滑渐变，因画风擅自把成年角色改成儿童，低质量，模糊，水印，标志，文字，字幕",
    ),
    "black-white-2d-comic-animation": StylePreset(
        key="black-white-2d-comic-animation", label="黑白二维漫画动画风格", category="2D插画", prod_style="3d",
        prompt="二维黑白漫画动画视觉，清晰墨线、纯黑块面与精细网点灰阶；线条粗细区分前后景，以分级阴影和排线呈现材质，构图强调人物剪影、动作方向和情绪，面部与空间细节可辨",
        negative="照片质感，三维渲染感，彩色残留，水墨晕染，照片灰阶，额外分格或对白框，低质量，模糊，水印，标志，文字，字幕",
    ),
    "high-quality-2d-action-anime": StylePreset(
        key="high-quality-2d-action-anime", label="高质量2D热血漫风格", category="2D插画", prod_style="3d",
        prompt="二维高精度动画画面，利落线稿、扎实人体结构与富有张力的姿态，鲜明但受控的冷暖配色；赛璐璐分级阴影、清楚高光与精绘环境，透视构图强调动作方向和视觉重心",
        negative="照片质感，三维渲染感，三维质感，特效淹没角色，擅自增加战斗或改变表情意图，低质量，模糊，水印，标志，文字，字幕",
    ),
    "eighties-cyberpunk-manga": StylePreset(
        key="eighties-cyberpunk-manga", label="大友克洋风格", category="2D插画", prod_style="3d",
        prompt="二维复古科幻漫画视觉，精密细线、写实人体比例和密集但有主次的环境结构；低饱和灰绿、钢蓝与局部红色，硬朗阴影、排线及手绘机械材质，透视准确、构图具有压迫感",
        negative="照片质感，三维渲染感，复刻具体人物或作品，现代霓虹泛滥，额外机械改造，低质量，模糊，水印，标志，文字，字幕",
    ),
    "dark-thick-paint-illustration": StylePreset(
        key="dark-thick-paint-illustration", label="暗色调厚涂风格插画", category="2D插画", prod_style="3d",
        prompt="二维暗色厚涂绘画，沉稳深褐、暗蓝与低饱和暖色，丰富笔触与明确体块；局部主光和厚重但有层次的阴影，材质通过色面、笔触与边缘虚实表现，构图聚焦人物和情绪",
        negative="照片质感，三维渲染感，纯黑遮蔽主体，数码塑料感，杂乱细节，低质量，模糊，水印，标志，文字，字幕",
    ),
    "midcentury-japanese-cartoon": StylePreset(
        key="midcentury-japanese-cartoon", label="手冢治虫时代卡通画风", category="2D插画", prod_style="3d",
        prompt="二维经典早期日式卡通视觉，圆润简洁造型、弹性墨线与富于表现力的五官；清爽有限配色、平涂和少量阴影，材质概括为图形，构图清晰、表情易读，保留角色辨识度",
        negative="照片质感，三维渲染感，现代高光特效，复杂写实纹理，复刻具体角色，擅自幼化人物，低质量，模糊，水印，标志，文字，字幕",
    ),
    "shanghai-animation-film": StylePreset(
        key="shanghai-animation-film", label="上美画风", category="2D插画", prod_style="3d",
        prompt="二维中国经典美术动画视觉，流畅手绘线条、民族装饰韵律与简洁造型；朱红、青绿、赭黄等传统色协调搭配，以平涂、淡染和纸上笔触表现材质，留白与层叠构图富于节奏，气质质朴雅致",
        negative="照片质感，三维渲染感，三维光泽，额外传统饰物，复刻具体动画角色，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-mythology": StylePreset(
        key="chinese-mythology", label="中国神话风格", category="2D插画", prod_style="3d",
        prompt="二维东方神话绘画，流畅有力的轮廓、细腻服饰线条和层叠空间；青绿、绛红与古金形成庄重配色，绘画式明暗、云雾般淡染与织物木石纹理，构图宏阔而含蓄",
        negative="照片质感，三维渲染感，无关神兽，法器，神光堆叠，不擅自增加神祇身份或改变剧本世界规则，低质量，模糊，水印，标志，文字，字幕",
    ),
    "two-dimensional-cartoon": StylePreset(
        key="two-dimensional-cartoon", label="二维卡通插画风格", category="2D插画", prod_style="3d",
        prompt="二维卡通插画，圆润概括形体、清楚轮廓与一致线条，明快协调的有限配色；平涂色块与简洁分级阴影，材质以必要纹理和形状区分，构图易读、表情自然、空间关系清楚",
        negative="照片质感，三维渲染感，写实照片，三维体积高光，不必要的复杂背景，低质量，模糊，水印，标志，文字，字幕",
    ),
    "dark-concept-art": StylePreset(
        key="dark-concept-art", label="黑暗原画概念风格", category="2D插画", prod_style="3d",
        prompt="二维暗色概念绘画，沉稳冷灰、深蓝与少量暖色，明确剪影和重点精绘；戏剧性局部光、厚重材质与空气透视构建空间，构图强调大形体和人物环境尺度，暗部仍保留层次",
        negative="照片质感，三维渲染感，全黑画面，照片拼贴，设计标注，擅自增加怪物，低质量，模糊，水印，标志，文字，字幕",
    ),
    "chinese-shadow-puppet": StylePreset(
        key="chinese-shadow-puppet", label="皮影戏插画风格", category="2D插画", prod_style="3d",
        prompt="二维皮影艺术视觉，侧面感与平面剪影语言、细致镂空线纹和半透明皮革纸质肌理；赭黄、朱红、墨黑与暖白协调，柔和背光透出层叠色彩，横向层次构图、轮廓清楚",
        negative="照片质感，三维渲染感，三维照片阴影，过细纹样遮住人物，擅自改变动作或视线方向，低质量，模糊，水印，标志，文字，字幕",
    ),
    "american-dark-illustration": StylePreset(
        key="american-dark-illustration", label="美式黑暗插画风格", category="2D插画", prod_style="3d",
        prompt="二维美式暗色插画，粗细鲜明的墨线、硬朗形体与有节制的厚涂，暗褐、深红和冷灰搭配；强烈局部光与大块阴影，皮革、织物和粗糙表面用笔触刻画，构图紧凑、情绪压迫",
        negative="照片质感，三维渲染感，全黑失去细节，无关恐怖符号，额外血腥内容，低质量，模糊，水印，标志，文字，字幕",
    ),
    "dark-manga": StylePreset(
        key="dark-manga", label="暗黑漫画风格", category="2D插画", prod_style="3d",
        prompt="二维暗黑漫画视觉，锋利墨线、密集排线与高反差黑白灰，有限暗色辅助；硬朗明暗分割和精细线纹表现皮肤衣料，紧凑框景、遮挡和倾斜透视营造不安，人物轮廓清楚",
        negative="照片质感，三维渲染感，额外对白框，过密线条遮住五官，无依据的血腥或畸变，低质量，模糊，水印，标志，文字，字幕",
    ),
    "minimal-illustration": StylePreset(
        key="minimal-illustration", label="简洁插画风格", category="2D插画", prod_style="3d",
        prompt="二维极简插画，精简线条、几何概括形体和少量必要细节，低饱和有限配色；平涂与轻微色块阴影区分层次，材质只保留识别特征，留白充足、构图均衡、主体直观",
        negative="照片质感，三维渲染感，复杂纹理，三维光泽，过度抽象损害人物或道具辨识度，低质量，模糊，水印，标志，文字，字幕",
    ),
    "retro-halftone-dark-gothic": StylePreset(
        key="retro-halftone-dark-gothic", label="复古半色调暗色调哥特风格", category="2D插画", prod_style="3d",
        prompt="二维复古哥特印刷插画，精细墨线、版画排线与半色调网点，墨黑、暗红和旧纸米色协调；强烈块面明暗、纸张颗粒和有限套色肌理，纵向构图与装饰性线条形成庄重压迫感",
        negative="照片质感，三维渲染感，噪点过密，额外文字边框，擅自增加宗教或恐怖物件，低质量，模糊，水印，标志，文字，字幕",
    ),
    "oriental-ink-wash": StylePreset(
        key="oriental-ink-wash", label="东方水墨画风", category="2D插画", prod_style="3d",
        prompt="二维东方水墨绘画，水墨浓淡结合少量青绿与赭色，流畅笔势、淡染和自然纸纹；光影依靠墨层虚实和大面积留白，近景用笔清晰、远景渐淡，构图舒展且有诗意，人物与物件形态可辨",
        negative="照片质感，三维渲染感，照片渲染，艳丽重彩，过度晕染遮蔽主体，低质量，模糊，水印，标志，文字，字幕",
    ),
    "pixel-art": StylePreset(
        key="pixel-art", label="像素风", category="2D插画", prod_style="3d",
        prompt="二维像素美术，统一像素网格、清晰阶梯边缘和有限调色板；以有层次的色块、局部抖动纹理和离散明暗表现材质与光线，轮廓简洁、构图易读，人物、场景和道具保持一致像素密度",
        negative="照片质感，三维渲染感，抗锯齿模糊，平滑渐变，照片纹理，额外游戏界面，低质量，模糊，水印，标志，文字，字幕",
    ),
}

LEGACY_STYLE_MAP: dict[str, str] = {"cinematic": "cinematic-realism", "guoman": "hong-kong-cinema", "anime": "modern-cel-anime", "ink": "oriental-ink-fantasy"}


# 场景 / 道具出图专用的短风格句：取自 SHUO Canvas 风格库（sceneVisualStyleDescriptions.js /
# propVisualStyleDescriptions.js，11-24 导入）。只覆盖从 SHUO 导入的 94 个；原 15 个没有，照旧走
# image_prompt._adapt_style 按类裁剪。SHUO 的场景句末尾还有一句「无人场景全景…」，我们的场景模板已有
# 空镜铁律和构图段，不重复加。
ASSET_KIND_STYLES: dict[str, dict[str, str]] = {
    "retro-atomic-punk": {
        "scene": "实拍胶片质感，奶油白、薄荷绿与暖橙，柔和日光，搪瓷、拉丝金属和玻璃的自然反射",
        "prop": "实拍胶片质感，奶油白、薄荷绿与暖橙，柔和光影，搪瓷、拉丝金属与玻璃反射自然",
    },
    "palace-intrigue-cool": {
        "scene": "写实电影质感，青黑、灰蓝与暗金，低调侧光与层叠空间，木石和金属纹理细腻",
        "prop": "写实电影质感，青黑、灰蓝与暗金，低调侧光，木石、丝织与金属纹理细腻",
    },
    "domestic-suspense-cool": {
        "scene": "写实电影质感，低饱和青灰，克制冷光与局部暖光，阴影保留环境材质细节",
        "prop": "写实电影质感，低饱和青灰，克制冷光与局部暖光，阴影保留物件表面细节",
    },
    "ancient-romance-soft-light": {
        "scene": "写实影视质感，粉白、浅青与柔暖色，柔和逆光和通透散景，木石与陈设纹理细腻",
        "prop": "写实影视质感，粉白、浅青与柔暖色，柔和逆光与通透高光，物件纹理细腻",
    },
    "japanese-youth-film": {
        "scene": "实拍胶片质感，清淡青绿与柔暖色，明亮自然光、细小颗粒与轻微高光晕染，日常环境质朴",
        "prop": "实拍胶片质感，清淡青绿与柔暖色，明亮柔光、细小颗粒与轻微高光晕染，物件触感自然",
    },
    "japanese-natural-life": {
        "scene": "写实生活摄影，米白、木色与低饱和绿，均匀窗光，木材、棉麻与陶器纹理自然",
        "prop": "写实摄影质感，米白、木色与低饱和绿，均匀柔光，木材、棉麻与陶器纹理自然",
    },
    "japanese-showa-film": {
        "scene": "昭和彩色胶片质感，暖米黄、褪色橄榄绿与柔和棕红，柔和光影、细腻颗粒、温和反差，材质纹理自然",
        "prop": "昭和彩色胶片质感，暖米黄、褪色橄榄绿与柔和棕红，柔和光影、细腻颗粒、温和反差，保留物件使用纹理",
    },
    "korean-urban-soft-light": {
        "scene": "写实都市剧质感，米白、浅灰与柔暖色，通透柔光与轻盈散景，室内材质精致真实",
        "prop": "写实影视质感，米白、浅灰与柔暖色，通透柔光与细腻高光，物件材质精致真实",
    },
    "domestic-urban-realism": {
        "scene": "写实影视质感，中性低饱和色彩，按环境呈现窗光、室内灯光与日夜差异；保留家具磨损、建筑和生活陈设的真实层次",
        "prop": "写实影视质感，中性低饱和色彩，自然光影与克制反射，保留物件表面的磨损和真实材质层次",
    },
    "wuxia-realistic-cinematography": {
        "scene": "实景电影质感，墨绿、灰褐与自然暖光，侧逆光与薄雾呈现山水空间，木石和金属材质真实",
        "prop": "写实电影质感，墨绿、灰褐与自然暖色，柔和侧逆光，木石、布料与金属纹理真实",
    },
    "nineties-realistic-film": {
        "scene": "纪实胶片质感，略褪色灰绿、土黄与暖色，中等反差、自然光与细腻颗粒，保留环境使用痕迹",
        "prop": "纪实胶片质感，略褪色灰绿、土黄与暖色，中等反差与细腻颗粒，保留物件使用痕迹",
    },
    "retro-narrative-film": {
        "scene": "写实胶片质感，棕褐、暗绿与暖金，窗光与局部灯光塑造层次，细腻颗粒、柔和高光与真实木材质感",
        "prop": "写实胶片质感，棕褐、暗绿与暖金，细腻颗粒与柔和高光，织物和木材纹理真实",
    },
    "american-classic-hollywood": {
        "scene": "经典电影质感，深红、墨绿与香槟金，精致主光与层次柔影，丝缎、皮革和金属的克制光泽",
        "prop": "经典电影质感，深红、墨绿与香槟金，层次柔影与细腻高光，丝缎、皮革和金属光泽克制",
    },
    "neon-cyber-cinema": {
        "scene": "写实科幻电影质感，深蓝青与局部品红、红色霓虹，有来源的发光与自然反射，金属、玻璃与潮湿表面细腻",
        "prop": "写实科幻电影质感，深蓝青与局部品红、红色反光，金属、玻璃和潮湿表面反射自然",
    },
    "nineties-chinese-rural-film": {
        "scene": "乡土纪实胶片质感，土黄、灰褐与低饱和草绿，质朴日光与室内昏暖光，木材、土石和粗布纹理自然",
        "prop": "乡土纪实胶片质感，土黄、灰褐与低饱和草绿，质朴柔光与细腻颗粒，木材、土石和粗布纹理自然",
    },
    "chinese-warm-blue-glow": {
        "scene": "写实东方幻想电影质感，琥珀暖光与清透月蓝，实际光源周围的柔和辉光，木石、织物和金属细节真实",
        "prop": "写实东方幻想电影质感，琥珀暖色与清透月蓝，克制柔和辉光，木石、织物和金属细节真实",
    },
    "old-industrial-cinema": {
        "scene": "复古工业胶片质感，烟灰、锈褐与暗黄，钨丝灯暖光与斜射窗光，金属磨损、油渍和空气微尘清晰",
        "prop": "复古工业胶片质感，烟灰、锈褐与暗黄，柔暖侧光与适量颗粒，保留金属磨损、油渍和粗糙表面纹理",
    },
    "japanese-black-white-film": {
        "scene": "黑白胶片质感，细腻灰阶、中等反差与柔和自然光，深黑与亮白保留木石纹理，空间层次清楚",
        "prop": "黑白胶片质感，细腻灰阶、中等反差与柔和光影，深黑与亮白均保留物件纹理",
    },
    "korean-cool-minimal-film": {
        "scene": "写实极简电影质感，灰白与冷青，均匀漫射柔光与中低反差，室内材质自然清洁，留白克制",
        "prop": "写实极简电影质感，灰白与冷青，均匀柔光和中低反差，物件材质自然清洁",
    },
    "wilderness-film": {
        "scene": "自然环境电影质感，岩褐、沙金与低饱和天空色，真实日光与硬朗阴影，风化岩石和尘土保留粗粝纹理",
        "prop": "写实电影质感，岩褐、沙金与低饱和冷色，自然光与硬朗阴影，保留风化、尘土与皮革的粗粝纹理",
    },
    "orange-yellow-film": {
        "scene": "写实暖调电影质感，琥珀橙与赭黄，柔和高光与中性暗部，环境材质纹理真实，暖色不过量覆盖",
        "prop": "写实暖调电影质感，琥珀橙与赭黄，柔和高光与中性暗部，物件材质纹理真实",
    },
    "retro-war-film": {
        "scene": "历史胶片质感，军绿、泥褐与铅灰，低饱和色彩、粗粝颗粒和自然硬光，金属、泥土与环境磨损真实",
        "prop": "历史胶片质感，军绿、泥褐与铅灰，低饱和色彩与粗粝颗粒，金属、布料和泥土的磨损纹理真实",
    },
    "horror-film": {
        "scene": "写实电影质感，墨绿、冷灰与暗褐，有来源的微弱灯光与有细节的暗部，墙面和织物材质真实，空间深处层次清楚",
        "prop": "写实电影质感，墨绿、冷灰与暗褐，微弱局部光与有细节的暗部，物件轮廓和材质清楚",
    },
    "retro-film-cinematography": {
        "scene": "胶片摄影质感，柔和暖中性色、细密颗粒和轻微高光晕染，温和反差与真实材质反射",
        "prop": "胶片摄影质感，柔和暖中性色、细密颗粒与轻微高光晕染，温和反差与真实材质反射",
    },
    "american-retro-weird-cinema": {
        "scene": "写实胶片质感，暗红、墨绿与暖黄，局部硬光和不对称阴影，丝绒、木材与玻璃纹理真实",
        "prop": "写实胶片质感，暗红、墨绿与暖黄，局部硬光与不对称阴影，丝绒、木材和玻璃纹理真实",
    },
    "absurd-high-key-white-film": {
        "scene": "高调电影质感，白、象牙色与极浅灰，宽柔光和微弱阴影，白色材质的粗糙度与空间层次清晰",
        "prop": "高调电影质感，白、象牙色与极浅灰，宽柔光和微弱阴影，白色物件的表面层次清晰",
    },
    "high-quality-animation-render": {
        "scene": "精致三维动画质感，丰富协调色彩，柔和全局光与细腻阴影，环境材质具有可信体积",
        "prop": "精致三维动画质感，丰富协调色彩，柔和全局光与细腻阴影，物件材质具有可信体积",
    },
    "stylized-3d-render": {
        "scene": "风格化三维质感，简化几何与清晰轮廓，有限主色与协调冷暖，柔和体积光影与干净材质",
        "prop": "风格化三维质感，简化几何与清晰轮廓，有限主色与协调冷暖，柔和体积光影和干净材质",
    },
    "blue-orange-cinema": {
        "scene": "写实电影质感，冷蓝青暗部与暖橙主光互补，克制饱和度、柔和高光过渡和真实材质反射",
        "prop": "写实电影质感，冷蓝青暗部与暖橙高光互补，饱和度克制，高光过渡柔和，材质反射真实",
    },
    "industrial-film": {
        "scene": "写实工业电影质感，钢灰与冷蓝，硬朗方向光与环境漫射光，金属、混凝土和玻璃的粗糙度与反射真实",
        "prop": "写实工业电影质感，钢灰与冷蓝，硬朗方向光与自然反射，金属、混凝土和玻璃粗糙度真实",
    },
    "american-economic-boom": {
        "scene": "生活胶片质感，奶油白、暖金、酒红与清透蓝，明亮柔光和细腻颗粒，皮革、玻璃与金属光泽克制",
        "prop": "生活胶片质感，奶油白、暖金、酒红与清透蓝，明亮柔光与细腻颗粒，皮革、玻璃和金属光泽克制",
    },
    "nineties-hong-kong-film": {
        "scene": "港式胶片质感，浓郁红绿、暖黄与冷色暗部对照，自然环境反射、细密颗粒和适量高光晕染",
        "prop": "港式胶片质感，浓郁红绿、暖黄与冷色暗部对照，细密颗粒、适量高光晕染与自然表面反射",
    },
    "technology-film": {
        "scene": "写实科技电影质感，冷白、银灰与低饱和蓝，清晰柔和反射，金属、玻璃与精细表面纹理可信",
        "prop": "写实科技电影质感，冷白、银灰与低饱和蓝，清晰柔和反射，金属、玻璃和精细表面纹理可信",
    },
    "suspense-film": {
        "scene": "写实电影质感，克制中性色与局部暖色，侧光与明暗分割，阴影保留环境材质细节，层叠空间清楚",
        "prop": "写实电影质感，克制中性色与局部暖色，侧光与明暗分割，阴影保留物件表面细节",
    },
    "greek-myth-film": {
        "scene": "写实史诗电影质感，象牙白、石灰色、古金与海蓝，宏阔自然光与厚重明暗，石材、金属和织物纹理真实",
        "prop": "写实史诗电影质感，象牙白、石灰色、古金与海蓝，厚重明暗，石材、金属、皮革与织物纹理真实",
    },
    "american-retro-cinema": {
        "scene": "生活胶片质感，暖棕、暗红与略褪色青绿，钨丝灯和自然窗光平衡，细密颗粒与物件使用纹理自然",
        "prop": "生活胶片质感，暖棕、暗红与略褪色青绿，温润光影与细密颗粒，物件使用纹理自然",
    },
    "hollywood-black-white-film": {
        "scene": "经典黑白胶片质感，浓黑、亮白与丰富灰阶，戏剧性光影与几何阴影，金属、玻璃与丝缎纹理清晰",
        "prop": "经典黑白胶片质感，浓黑、亮白与丰富灰阶，细腻颗粒，丝缎、金属和玻璃的高光纹理清晰",
    },
    "3d-cartoon-miniature": {
        "scene": "三维微缩模型质感，圆润简化造型与清新色彩，柔和棚光和接触阴影，哑光树脂、木纸纹理自然",
        "prop": "三维微缩模型质感，圆润简化造型与清新色彩，柔和棚光与细腻接触阴影，哑光树脂和木纸纹理自然",
    },
    "western-3d-cartoon-painting": {
        "scene": "三维卡通体积与手绘表面质感，暖色与清晰色块，柔和定向光，材质保留手绘纹理和少量笔触",
        "prop": "三维卡通体积与手绘表面质感，暖色与清晰色块，柔和定向光，材质保留手绘纹理与少量笔触",
    },
    "western-stylized-3d": {
        "scene": "风格化三维质感，鲜明轮廓与块面转折，克制互补配色、清晰体积阴影，材质分区和粗糙度自然",
        "prop": "风格化三维质感，鲜明轮廓与块面转折，克制互补配色与清晰体积阴影，材质分区和粗糙度自然",
    },
    "3d-digital-sculpture": {
        "scene": "三维数字雕刻质感，清晰体块与细腻雕刻纹理，统一中性配色、柔和侧光与接触阴影",
        "prop": "三维数字雕刻质感，清晰体块与细腻雕刻纹理，统一中性配色，柔和侧光与接触阴影",
    },
    "anime-concept-art": {
        "scene": "二维动漫概念绘画，清晰线稿、概括色块与细腻局部笔触，协调冷暖与绘画明暗，轮廓干净",
        "prop": "二维动漫概念绘画，清晰线稿、概括色块与细腻局部笔触，协调冷暖与绘画明暗，物件轮廓干净",
    },
    "chinese-3d-hd-render": {
        "scene": "精致国风三维质感，青绿、米白与淡金，柔和自然光和细腻阴影，丝织、玉石与木材纹理细腻",
        "prop": "精致国风三维质感，青绿、米白与淡金，柔和自然光和细腻阴影，丝织、玉石与木材纹理细腻",
    },
    "purple-tone-film": {
        "scene": "写实电影质感，深紫、灰紫与低饱和蓝，少量暖色平衡，柔和光影与真实材质反射",
        "prop": "写实电影质感，深紫、灰紫与低饱和蓝，少量暖色平衡，柔和光影与真实材质反射",
    },
    "american-3d-cartoon-game-art": {
        "scene": "三维卡通游戏美术质感，鲜明色彩与简洁体块，干净光影、手绘纹理和概括材质",
        "prop": "三维卡通游戏美术质感，鲜明色彩与简洁体块，干净光影，手绘纹理与概括材质",
    },
    "3d-blind-box-paint": {
        "scene": "三维玩具涂装质感，圆润轮廓、干净色块与统一树脂光泽，柔和光影和细腻接触阴影",
        "prop": "三维玩具涂装质感，圆润轮廓、干净色块与统一树脂光泽，柔和光影与细腻接触阴影",
    },
    "anime-2d-on-3d": {
        "scene": "三维体积的二维动漫渲染，清晰描边、平涂色块与赛璐璐阴影，配色统一，材质光泽克制",
        "prop": "三维体积的二维动漫渲染，清晰描边、平涂色块与赛璐璐阴影，配色统一，材质光泽克制",
    },
    "surreal-3d-render": {
        "scene": "精细三维渲染质感，协调鲜明色彩，柔和光影与清晰反射，材质纹理和体积细腻",
        "prop": "精细三维渲染质感，协调鲜明色彩，柔和光影与清晰反射，物件纹理和体积细腻",
    },
    "ue5-realistic-render": {
        "scene": "高精度三维写实质感，自然色彩与细腻全局光影，可信反射和接触阴影，环境材质纹理真实",
        "prop": "高精度三维写实质感，自然色彩与细腻全局光影，可信反射、接触阴影和物件表面纹理",
    },
    "chinese-3d-cinematic-render": {
        "scene": "国风三维电影质感，青绿、米白与暖金，细腻全局光影，织物、木石和金属纹理清晰",
        "prop": "国风三维电影质感，青绿、米白与暖金，细腻全局光影，织物、木石和金属纹理清晰",
    },
    "3d-cartoon-render": {
        "scene": "圆润三维卡通质感，明快协调配色，柔和光影与清晰体积，表面纹理简洁",
        "prop": "圆润三维卡通质感，明快协调配色，柔和光影与清晰体积，表面纹理简洁",
    },
    "american-cartoon-3d-render": {
        "scene": "美式三维动画质感，鲜明色块与圆润轮廓，柔和全局光和细腻阴影，材质光泽自然",
        "prop": "美式三维动画质感，鲜明色块与圆润轮廓，柔和全局光和细腻阴影，材质光泽自然",
    },
    "3d-thick-paint": {
        "scene": "三维体积结合厚涂笔触，浓郁协调配色，绘画明暗与手绘材质，轮廓和表面纹理清晰",
        "prop": "三维体积结合厚涂笔触，浓郁协调配色，绘画明暗与手绘材质，轮廓和表面纹理清晰",
    },
    "3d-pbr-realism": {
        "scene": "物理材质三维写实质感，自然色彩、真实粗糙度、反射与透光，细腻全局光影和表面纹理",
        "prop": "物理材质三维写实质感，自然色彩与真实粗糙度、反射和透光，细腻全局光影与表面纹理",
    },
    "3d-game-render": {
        "scene": "精细三维游戏美术质感，清晰轮廓与协调配色，统一光影，贴图和材质细节可信",
        "prop": "精细三维游戏美术质感，清晰轮廓与协调配色，统一光影，贴图与材质细节可信",
    },
    "3d-simple-cartoon-character": {
        "scene": "简约三维卡通环境，圆润几何与柔和配色，干净光影、哑光材质和细腻接触阴影",
        "prop": "简约三维卡通物件，圆润几何与柔和配色，干净光影、哑光材质与细腻接触阴影",
    },
    "3d-cartoon-animation": {
        "scene": "三维卡通动画质感，圆润轮廓与协调色彩，柔和全局光影、简洁材质与清晰体积",
        "prop": "三维卡通动画质感，圆润轮廓与协调色彩，柔和全局光影、简洁材质与清晰体积",
    },
    "american-game-concept-art": {
        "scene": "二维游戏概念绘画，鲜明块面与厚涂笔触，协调冷暖，材质细节与绘画光影清晰",
        "prop": "二维游戏概念绘画，鲜明块面与厚涂笔触，协调冷暖，物件材质与绘画光影清晰",
    },
    "retro-y2k-fantasy": {
        "scene": "复古数字插画质感，冰蓝、银紫与糖果粉，柔和渐变、珍珠高光与细腻数字纹理",
        "prop": "复古数字插画质感，冰蓝、银紫与糖果粉，柔和渐变、珍珠高光与细腻数字纹理",
    },
    "japanese-flat-illustration": {
        "scene": "二维平涂插画，干净线稿、清淡配色和清晰色块，少量分级阴影与细腻纸感纹理",
        "prop": "二维平涂插画，干净线稿、清淡配色与清晰色块，少量分级阴影与细腻纸感纹理",
    },
    "vaporwave-illustration": {
        "scene": "二维数字插画，粉紫、青蓝与柔和橙色渐变，柔和辉光、复古数字颗粒和层叠平面",
        "prop": "二维数字插画，粉紫、青蓝与柔和橙色渐变，克制辉光、复古数字颗粒与简洁材质",
    },
    "3d-fantasy-rpg": {
        "scene": "三维幻想游戏美术质感，宝石色与土石色协调，清晰体积光影和空气透视，木石与金属纹理细致",
        "prop": "三维幻想游戏美术质感，宝石色与土石色协调，清晰体积光影，皮革、木石与金属纹理细致",
    },
    "cyberpunk-digital-illustration": {
        "scene": "二维数字绘画，深蓝青与局部品红霓虹，清晰线条和绘画光影，金属、玻璃与潮湿表面的笔触细节",
        "prop": "二维数字绘画，深蓝青与局部品红反光，清晰线条与绘画光影，金属、玻璃和潮湿表面的笔触细节",
    },
    "game-concept-art": {
        "scene": "二维概念绘画，清晰块面与细腻局部笔触，协调冷暖，绘画光影与材质纹理统一",
        "prop": "二维概念绘画，清晰块面与细腻局部笔触，协调冷暖，物件光影和材质纹理统一",
    },
    "chinese-anime": {
        "scene": "二维国漫质感，清晰线稿、雅致配色与赛璐璐明暗，环境的绘画纹理细腻",
        "prop": "二维国漫质感，清晰线稿、雅致配色与赛璐璐明暗，物件的绘画纹理细腻",
    },
    "clay-animation": {
        "scene": "三维手工粘土质感，温和色彩与哑光表面，细微压痕和手工纹理，柔和光影与接触阴影",
        "prop": "三维手工粘土质感，温和色彩与哑光表面，细微压痕和手工纹理，柔和光影与接触阴影",
    },
    "enhanced-3d-cartoon-render": {
        "scene": "精致三维卡通质感，鲜明协调配色、细腻全局光影，柔和体积与丰富材质纹理",
        "prop": "精致三维卡通质感，鲜明协调配色与细腻全局光影，柔和体积与丰富材质纹理",
    },
    "chinese-3d-fantasy-animation": {
        "scene": "国风三维动画质感，青绿、暖金与协调冷暖色彩，柔和光影，织物、木石与金属材质细腻",
        "prop": "国风三维动画质感，青绿、暖金与协调冷暖色彩，柔和光影，织物、木石与金属材质细腻",
    },
    "3d-glossy-latex": {
        "scene": "三维光泽材质质感，干净配色、平滑表面与柔和镜面高光，连续反射，体积和接触阴影清晰",
        "prop": "三维光泽材质质感，干净配色、平滑表面与柔和镜面高光，连续反射，体积与接触阴影清晰",
    },
    "3d-jelly-plastic": {
        "scene": "三维半透明塑料质感，清透色彩、柔和透光与细腻高光，表面圆润，接触阴影轻柔",
        "prop": "三维半透明塑料质感，清透色彩、柔和透光与细腻高光，表面圆润，接触阴影轻柔",
    },
    "surreal-melting-dream": {
        "scene": "超现实主义绘画质感，暖赭、金褐与冷蓝协调，细腻油画笔触、柔和过渡与清晰明暗",
        "prop": "超现实主义绘画质感，暖赭、金褐与冷蓝协调，细腻油画笔触、柔和色彩过渡与清晰明暗",
    },
    "stop-motion-animation": {
        "scene": "手工模型动画质感，协调低饱和配色，真实纸布、木材与模型表面纹理，柔和光影和接触阴影",
        "prop": "手工模型动画质感，协调低饱和配色，真实纸布、木材与模型表面纹理，柔和光影与接触阴影",
    },
    "black-white-ink": {
        "scene": "二维水墨质感，黑白灰阶、墨色浓淡与宣纸纹理，干湿笔触与自然晕染",
        "prop": "二维水墨质感，黑白灰阶、墨色浓淡与宣纸纹理，干湿笔触与自然晕染，物件形态可辨",
    },
    "western-3d-cartoon": {
        "scene": "西式三维卡通质感，鲜明协调色块、圆润轮廓和柔和体积光影，材质简洁自然",
        "prop": "西式三维卡通质感，鲜明协调色块，圆润轮廓与柔和体积光影，材质简洁自然",
    },
    "high-definition-3d-realism": {
        "scene": "高清三维写实质感，自然色彩与细腻光影，可信环境纹理，反射和粗糙度真实",
        "prop": "高清三维写实质感，自然色彩与细腻光影，可信物件表面纹理，反射与粗糙度真实",
    },
    "american-comic-animation": {
        "scene": "二维美式漫画质感，粗细鲜明的轮廓线、高对比色块与网点纹理，绘画明暗清晰",
        "prop": "二维美式漫画质感，鲜明轮廓线、高对比色块与网点纹理，物件绘画明暗清晰",
    },
    "retro-textured-psychedelic": {
        "scene": "二维复古插画，浓郁互补色、印刷颗粒和纸感肌理，流动曲线与图案色块鲜明",
        "prop": "二维复古插画，浓郁互补色、印刷颗粒与纸感肌理，手绘线条与图案色块鲜明",
    },
    "childrens-crayon": {
        "scene": "二维蜡笔画质感，明快温暖配色、质朴线条与不均匀涂色，蜡笔颗粒和纸张纹理清晰",
        "prop": "二维蜡笔画质感，明快温暖配色、质朴线条与不均匀涂色，蜡笔颗粒与纸张纹理清晰",
    },
    "black-white-2d-comic-animation": {
        "scene": "二维黑白漫画质感，清晰墨线、纯黑块面和精细网点灰阶，分级阴影与排线呈现环境材质",
        "prop": "二维黑白漫画质感，清晰墨线、纯黑块面与网点灰阶，分级阴影与排线表现物件材质",
    },
    "high-quality-2d-action-anime": {
        "scene": "二维高精度动画环境，利落线稿、鲜明受控的冷暖配色，赛璐璐分级阴影、清楚高光和精绘空间",
        "prop": "二维高精度动画质感，利落线稿与鲜明受控配色，赛璐璐分级阴影、清楚高光与精绘物件轮廓",
    },
    "eighties-cyberpunk-manga": {
        "scene": "二维复古科幻漫画环境，精密细线与有主次的环境结构，灰绿、钢蓝与局部红色，硬朗阴影和手绘机械材质",
        "prop": "二维复古科幻漫画质感，精密细线，灰绿、钢蓝与局部红色，硬朗阴影、排线与手绘机械材质",
    },
    "dark-thick-paint-illustration": {
        "scene": "二维暗色厚涂绘画，深褐、暗蓝与低饱和暖色，丰富笔触、明确体块和有层次的阴影",
        "prop": "二维暗色厚涂绘画，深褐、暗蓝与低饱和暖色，丰富笔触、明确体块与有层次的阴影",
    },
    "midcentury-japanese-cartoon": {
        "scene": "二维经典早期日式卡通环境，圆润简洁造型与弹性墨线，清爽有限配色、平涂和少量阴影",
        "prop": "二维经典早期日式卡通质感，圆润简洁造型与弹性墨线，清爽有限配色、平涂与少量阴影",
    },
    "shanghai-animation-film": {
        "scene": "二维中国经典美术动画质感，流畅手绘线条，朱红、青绿与赭黄协调，平涂、淡染和纸上笔触",
        "prop": "二维中国经典美术动画质感，流畅手绘线条，朱红、青绿与赭黄协调，平涂、淡染与纸上笔触",
    },
    "chinese-mythology": {
        "scene": "二维东方神话绘画质感，流畅轮廓与层叠空间，青绿、绛红与古金配色，绘画明暗、淡染与木石纹理",
        "prop": "二维东方神话绘画质感，流畅轮廓，青绿、绛红与古金配色，绘画明暗、淡染与织物木石纹理",
    },
    "two-dimensional-cartoon": {
        "scene": "二维卡通插画，圆润概括形体与一致线条，明快有限配色、平涂色块和简洁分级阴影",
        "prop": "二维卡通插画，圆润概括形体与一致线条，明快有限配色、平涂色块与简洁分级阴影",
    },
    "dark-concept-art": {
        "scene": "二维暗色概念绘画，冷灰、深蓝与少量暖色，重点精绘、戏剧性局部光和空气透视，暗部保留空间层次",
        "prop": "二维暗色概念绘画，冷灰、深蓝与少量暖色，重点精绘、戏剧性局部光与厚重材质，暗部保留物件细节",
    },
    "chinese-shadow-puppet": {
        "scene": "二维皮影艺术质感，平面剪影、镂空线纹和半透明皮革纸质肌理，赭黄、朱红、墨黑与暖白，柔和背光和横向空间层次",
        "prop": "二维皮影艺术质感，平面剪影、镂空线纹与半透明皮革纸质肌理，赭黄、朱红、墨黑与暖白，柔和背光",
    },
    "american-dark-illustration": {
        "scene": "二维美式暗色插画，鲜明墨线与硬朗形体，暗褐、深红和冷灰，局部光、大块阴影与粗糙表面笔触",
        "prop": "二维美式暗色插画，鲜明墨线与硬朗形体，暗褐、深红与冷灰，局部光、大块阴影与粗糙表面笔触",
    },
    "dark-manga": {
        "scene": "二维暗黑漫画环境，锋利墨线、密集排线与高反差黑白灰，有限暗色，硬朗明暗分割与精细材质线纹",
        "prop": "二维暗黑漫画质感，锋利墨线、密集排线与高反差黑白灰，有限暗色，硬朗明暗与精细材质线纹",
    },
    "minimal-illustration": {
        "scene": "二维极简插画，精简线条、几何形体与低饱和有限配色，平涂和轻微色块阴影，留白充足、空间易读",
        "prop": "二维极简插画，精简线条、几何形体与低饱和有限配色，平涂与轻微色块阴影，保留物件识别特征",
    },
    "retro-halftone-dark-gothic": {
        "scene": "二维复古哥特印刷质感，精细墨线、版画排线和半色调网点，墨黑、暗红与旧纸米色，强烈块面明暗和有限套色肌理",
        "prop": "二维复古哥特印刷质感，精细墨线、版画排线与半色调网点，墨黑、暗红与旧纸米色，块面明暗与有限套色肌理",
    },
    "oriental-ink-wash": {
        "scene": "二维东方水墨质感，墨色浓淡与少量青绿、赭色，流畅笔势、淡染和自然纸纹，近景清晰、远景渐淡",
        "prop": "二维东方水墨质感，墨色浓淡与少量青绿、赭色，流畅笔势、淡染与自然纸纹，物件轮廓清楚",
    },
    "pixel-art": {
        "scene": "二维像素美术，统一像素网格、阶梯边缘和有限调色板，层次色块、局部抖动纹理与离散明暗，环境像素密度一致",
        "prop": "二维像素美术，统一像素网格、阶梯边缘与有限调色板，层次色块、局部抖动纹理与离散明暗，物件细节可辨",
    },
}

_PRESET_KEY_BY_PROMPT = {preset.prompt: key for key, preset in STYLE_PRESETS.items()}


def asset_kind_style(style: str | None, kind: str | None) -> str:
    """项目生效风格正好是某个预设的正向词时，取该预设给场景 / 道具写的短风格句；没有返回空串。

    按正向词全文匹配（不按 style_key）：选预设时前端把正向词写进 style_prompt，用户改过的自定义
    风格就对不上，退回按类裁剪，不擅自替换用户自己写的风格。
    """
    if kind not in ("scene", "prop"):
        return ""
    key = _PRESET_KEY_BY_PROMPT.get(" ".join(str(style or "").split()))
    return (ASSET_KIND_STYLES.get(key or "") or {}).get(kind, "")


def preset_for(key: str | None) -> StylePreset | None:
    """按 key 取预设，兼容旧 key；取不到返回 None。"""
    key = str(key or "").strip()
    if not key:
        return None
    return STYLE_PRESETS.get(key) or STYLE_PRESETS.get(LEGACY_STYLE_MAP.get(key, ""))


def _fallback_preset(config: dict | None, prod_style: str | None) -> StylePreset | None:
    cfg = config or {}
    preset = preset_for(cfg.get("style_key"))
    if preset is not None:
        return preset
    if (prod_style or cfg.get("prod_style")) == "realistic":
        return STYLE_PRESETS[REALISTIC_STYLE_KEY]
    return None


def effective_style(config: dict | None, prod_style: str | None = None) -> str:
    """项目当前生效的风格正向词。"""
    custom = str((config or {}).get("style_prompt") or "").strip()
    if custom:
        return upgrade_stored_style(config, "prompt") or custom
    preset = _fallback_preset(config, prod_style)
    return preset.prompt if preset is not None else DEFAULT_STYLE


def effective_style_negative(config: dict | None, prod_style: str | None = None) -> str:
    """项目当前生效的风格负向词：自定义负向词 → 预设负向词（自定义正向词时不配预设负向词）。"""
    cfg = config or {}
    custom = str(cfg.get("style_negative") or "").strip()
    if custom:
        return upgrade_stored_style(cfg, "negative") or custom
    if str(cfg.get("style_prompt") or "").strip():
        preset = preset_for(cfg.get("style_key"))
        if preset is not None and preset.prompt in (
            str(cfg.get("style_prompt") or "").strip(), upgrade_stored_style(cfg, "prompt"),
        ):
            return preset.negative
        return ""
    preset = _fallback_preset(config, prod_style)
    return preset.negative if preset is not None else ""


def is_live_action(config: dict | None, prod_style: str | None = None) -> bool:
    """写实（真人电影级）项目：prod_style=realistic，或所选预设属于真人电影级。"""
    cfg = config or {}
    if (prod_style or cfg.get("prod_style")) == "realistic":
        return True
    preset = preset_for(cfg.get("style_key"))
    return bool(preset is not None and preset.prod_style == "realistic")


# ------------------------------------------------------------------ 素材提示词风格过期
def _phrases(text: str) -> list[str]:
    return [part.strip(" 。") for part in re.split(r"[，,；;。]", text or "") if len(part.strip(" 。")) >= 2]


_KNOWN_STYLE_PHRASES = frozenset(
    phrase
    for text in [DEFAULT_STYLE, *(preset.prompt for preset in STYLE_PRESETS.values())]
    for phrase in _phrases(text)
)


def prompt_style_segment(prompt: str) -> str:
    """素材出图提示词里的风格段：新模板取【风格】那一行；老的平铺提示词取第一句。"""
    text = str(prompt or "")
    match = re.search(r"【风格】([^\n【]*)", text)
    if match:
        return match.group(1).split("；均匀")[0].strip()
    return text.split("。")[0].strip()


def asset_style_stale(prompt: str, style: str) -> bool:
    """素材提示词里的风格段是另一套风格（≠ 项目当前生效风格）。

    只认风格库里出现过的短语，避免把描述文字误判成风格；按类裁剪过的风格段只要短语都在
    当前风格里就不算过期。
    """
    segment = prompt_style_segment(prompt)
    if not segment:
        return False
    current = str(style or "")
    if any(text and text in segment for text in (asset_kind_style(current, "scene"), asset_kind_style(current, "prop"))):
        return False  # 场景 / 道具用的是当前风格的专用短句，不算过期
    known = [phrase for phrase in _phrases(segment) if phrase in _KNOWN_STYLE_PHRASES]
    return any(phrase not in current for phrase in known)


# ------------------------------------------------------------------ 素材风格 hash（出图时记下）
ASSET_STYLE_HASH_KEY = "asset_style_hashes"


def style_hash(style: str | None) -> str:
    """当前生效风格文本的短 hash（空白归一后计算）。"""
    import hashlib

    text = " ".join(str(style or "").split())
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def record_asset_style(project, asset_id: str, style: str | None) -> None:
    """出图成功时调用：把当时的风格 hash 记进 project.config_json（不加字段、不迁移）。"""
    if project is None or not asset_id:
        return
    config = dict(getattr(project, "config_json", None) or {})
    hashes = dict(config.get(ASSET_STYLE_HASH_KEY) or {})
    hashes[str(asset_id)] = style_hash(style)
    config[ASSET_STYLE_HASH_KEY] = hashes
    project.config_json = config  # 重新赋值，JSON 列才会被标脏


def asset_style_stale_by_hash(config: dict | None, asset_id: str, style: str | None) -> bool:
    """素材出图时记下的风格 hash ≠ 当前风格 hash → 需要重新生成。没记录过的不判过期。"""
    hashes = (config or {}).get(ASSET_STYLE_HASH_KEY) or {}
    recorded = hashes.get(str(asset_id)) if isinstance(hashes, dict) else None
    return bool(recorded) and recorded != style_hash(style)


# ---------------------------------------------------------------- 11-25 P6 / P10
# 黑白类预设：服装、道具的颜色锁在黑白画面里没有意义，官方英文稿改写成深浅明暗。
MONOCHROME_STYLE_KEYS = frozenset({
    "classic-film-noir", "japanese-black-white-film", "hollywood-black-white-film",
    "black-white-ink", "black-white-2d-comic-animation",
})
FLAT_2D_CATEGORY = "2D插画"


def _preset_of(style_key: str | None, style_text: str | None = ""):
    key = (style_key or "").strip() or _PRESET_KEY_BY_PROMPT.get(" ".join(str(style_text or "").split()), "")
    return STYLE_PRESETS.get(key)


def is_monochrome_style(style_key: str | None, style_text: str | None = "") -> bool:
    preset = _preset_of(style_key, style_text)
    if preset is not None and preset.key in MONOCHROME_STYLE_KEYS:
        return True
    text = str(style_text or "")
    return "黑白" in text or "monochrome" in text.lower()


# 11-25 晚：官方 H3 的 Style 底句按预设写。原来 3D 类一律套「3D anime CG, cel-shaded…」，
# 定格动画、黏土、微缩、写实三维这些都被写成了动漫赛璐璐（实测「一段治愈短片」定格动画项目出成真人实拍）。
# 只列和「3D 动漫赛璐璐」明显不同的预设；没列的照旧走 3D 动漫风格锁。
STYLE_MEDIUM_EN: dict[str, str] = {
    "stop-motion-animation": "Stop-motion animation with handcrafted physical puppets on a miniature practical set, tactile fabric, wood, paper and resin surfaces, slight handmade irregularity, soft studio lighting with real contact shadows",
    "claymation-stop-motion": "Claymation stop-motion animation with handmade clay puppets and a miniature practical set, visible fingerprint texture, soft studio lighting, shallow depth of field",
    "clay-animation": "Clay animation with soft rounded handmade clay puppets, subtle finger-press marks, matte clay surfaces, soft studio lighting with real contact shadows",
    "3d-cartoon-miniature": "3D miniature diorama render with rounded simplified forms at a consistent small scale, matte resin, wood and paper textures, soft studio light, gentle tilt-shift depth of field",
    "3d-blind-box-paint": "3D designer-toy figure render with compact rounded forms, clean painted color blocks, matte resin with small glossy accents, soft studio lighting",
    "3d-digital-sculpture": "3D digital sculpture render with accurate sculpted forms in a unified sculptural material, soft side lighting and contact shadows",
    "3d-glossy-latex": "Stylized 3D render in a glossy latex material language with smooth continuous curved forms, broad soft highlights and clean contact shadows",
    "3d-jelly-plastic": "Stylized 3D render of translucent soft jelly-plastic forms with gentle refraction, clear candy colors and soft backlighting",
    "high-quality-3d-animation": "Feature-film 3D animation with expressive rounded character design, appealing shape language, warm cinematic lighting and soft stylized shading",
    "high-quality-animation-render": "Polished feature-film 3D animation render with moderately stylized unified proportions, soft global illumination and layered shadows",
    "stylized-3d-render": "Stylized 3D render with clear silhouettes, simplified geometry, moderately exaggerated proportions and soft clean volumetric shading",
    "3d-cartoon-render": "3D cartoon render with simple rounded volumes, clear outlines in form, bright harmonious colors and soft clean shading",
    "3d-cartoon-animation": "3D cartoon animation with consistent character design, springy poses, bright harmonious colors and soft volumetric lighting",
    "3d-simple-cartoon-character": "Minimal 3D cartoon render with rounded geometric forms, simplified features, soft low-saturation colors and matte materials",
    "enhanced-3d-cartoon-render": "Detailed 3D cartoon render with bold silhouettes, stylized proportions, rich facial and hair detail and soft global illumination",
    "western-3d-cartoon": "Western 3D cartoon animation with rounded bold forms, moderate exaggeration, bright color blocks and soft clean lighting",
    "western-3d-cartoon-painting": "3D cartoon with hand-painted surface textures, rounded forms, bold silhouettes and soft directional light",
    "western-stylized-3d": "Western stylized 3D animation with strong planar form changes, characterful proportions, strong key and rim light",
    "american-cartoon-3d-render": "American 3D cartoon feature animation with expressive faces, characterful silhouettes, warm key light and clear rim light",
    "american-3d-cartoon-game-art": "3D stylized cartoon game art with exaggerated consistent proportions, strong silhouettes, hand-painted textures",
    "3d-thick-paint": "Painterly 3D render with thick painted brush-stroke surfaces over 3D volumes and dramatic painterly lighting",
    "painterly-3d-series": "Painterly 3D animated series look with stylized realistic proportions, hand-painted texture overlays and dramatic rim light",
    "surreal-3d-render": "Surreal 3D render with precise forms and materials, soft pastel or warm-cool contrast, realistic reflections and dreamlike space",
    "ue5-realistic-render": "Realistic real-time 3D CG render with true-to-scale forms, believable global illumination and physically based materials, clearly a 3D render rather than live-action footage",
    "3d-pbr-realism": "Realistic physically based 3D render with accurate proportions and believable materials, natural neutral color, clearly a 3D render rather than live-action footage",
    "high-definition-3d-realism": "High-definition realistic 3D CG render with true proportions and natural color, believable reflections and contact shadows, clearly a 3D render rather than live-action footage",
    "3d-game-render": "Polished 3D game cinematic render with clear character silhouettes, believable environments and directional key and rim light",
    "3d-fantasy-rpg": "3D fantasy RPG cinematic render with clear silhouettes, jewel and earth tones, dramatic key light and atmospheric perspective",
    "chinese-3d-hd-render": "Refined Chinese-style 3D CG render with flowing contours, gentle faces, celadon, ivory and pale-gold palette and soft natural light",
    "chinese-3d-fantasy-animation": "Chinese fantasy 3D CG animation with flowing forms, refined faces and rhythmic character design, indigo, warm gold and crimson palette, soft key light with light volumetric haze",
    "chinese-3d-cinematic-render": "Chinese-style cinematic 3D CG render with refined forms, deep indigo and warm gold contrast, layered key and back light",
}


def style_medium_en(style_key: str | None, style_text: str | None = "") -> str:
    """官方 H3 的 Style 底句（英文媒介）；预设没单独配就返回空串，调用方照旧用 3D 动漫底句。"""
    preset = _preset_of(style_key, style_text)
    return STYLE_MEDIUM_EN.get(preset.key, "") if preset is not None else ""


def is_flat_2d_style(style_key: str | None, style_text: str | None = "") -> bool:
    """2D 插画类预设（水墨、像素、皮影……）：prod_style 是 3d，但不能套 3D 动漫母提示词的风格锁。"""
    preset = _preset_of(style_key, style_text)
    if preset is not None:
        # 打磨11：日式动漫（赛璐璐 / 手绘）和美漫、暗黑插画、水墨奇幻也是二维画面，原来被当 3D 动漫写成 3D anime CG
        return preset.category == FLAT_2D_CATEGORY or preset_medium(preset.key) in (MEDIUM_2D, MEDIUM_2D_PAINT)
    text = str(style_text or "")
    return (any(w in text for w in ("二维", "2D", "平面插画", "手绘插画"))
            and not any(w in text for w in ("三维", "3D", "真人", "实拍")))


# ---------------------------------------------------------------- 11-25 打磨11：媒介分类
# 素材定妆图的【风格锁定】和官方 H3 的 2D 判断都按「媒介」走，不再只靠风格正文里有没有「三维 / 二维 / 真人」。
# 预设按 key 定死（类别 + 少数例外），用户改过的自定义风格才按关键词猜。
MEDIUM_LIVE = "live"            # 真人实拍
MEDIUM_2D = "2d"                # 二维动画 / 日漫赛璐璐 / 2D 插画类
MEDIUM_2D_PAINT = "2d_paint"    # 二维绘画插画（美漫图像小说、暗黑奇幻插画、水墨奇幻）
MEDIUM_3D = "3d"                # 三维动画 / 卡通 / 风格化三维
MEDIUM_3D_REAL = "3d_real"      # 写实三维 CG（UE5 / PBR）：真实比例，但仍是渲染，不是实拍
MEDIUM_PHYSICAL = "physical"    # 实体模型：定格、黏土、微缩、潮玩手办

_MEDIUM_BY_CATEGORY = {"真人电影级": MEDIUM_LIVE, "2D插画": MEDIUM_2D, "日式动漫": MEDIUM_2D, "3D动漫": MEDIUM_3D}
_MEDIUM_BY_KEY = {
    "stop-motion-animation": MEDIUM_PHYSICAL,
    "claymation-stop-motion": MEDIUM_PHYSICAL,
    "clay-animation": MEDIUM_PHYSICAL,
    "3d-cartoon-miniature": MEDIUM_PHYSICAL,
    "3d-blind-box-paint": MEDIUM_PHYSICAL,
    "ue5-realistic-render": MEDIUM_3D_REAL,
    "3d-pbr-realism": MEDIUM_3D_REAL,
    "high-definition-3d-realism": MEDIUM_3D_REAL,
    "american-graphic-novel": MEDIUM_2D_PAINT,      # 11-26 类别改到 2D插画；这里定死二维绘画，不按类别变成二维动画
    "dark-fantasy-illustration": MEDIUM_2D_PAINT,   # 风格实验室
    "oriental-ink-fantasy": MEDIUM_2D_PAINT,        # 风格实验室
}


def preset_medium(style_key: str | None, style_text: str | None = "") -> str:
    """预设的媒介（按 key，或正文和某个预设完全一致）；不是预设返回空串。"""
    preset = _preset_of(style_key, style_text)
    if preset is None:
        return ""
    return _MEDIUM_BY_KEY.get(preset.key) or _MEDIUM_BY_CATEGORY.get(preset.category, "")


# 自定义风格按关键词猜：先去掉「不要三维感」「非真人」这类否定说法，免得把否定的媒介当成要的媒介
_NEGATED = re.compile(r"(?:不要|不是|不用|避免|禁止|拒绝|并非|而非|非(?!常))[^，,；;。、\n]*")
_PHYSICAL_WORDS = ("定格", "黏土", "粘土", "实体模型", "手工模型", "微缩模型", "潮玩模型", "手办", "毛毡", "木偶动画", "人偶动画")
_3D_WORDS = ("三维", "3D", "3d")
_3D_REAL_WORDS = ("写实三维", "三维写实", "真实感三维", "写实的三维", "写实3D", "3D写实", "超写实三维")
_2D_ANIME_WORDS = ("日漫", "赛璐璐", "动漫", "二维动画", "手绘动画", "漫画", "二维", "2D", "像素")
_2D_PAINT_WORDS = ("插画", "水墨", "水彩", "国画", "版画", "油画", "剪纸", "皮影", "蜡笔", "工笔", "手绘", "绘画", "厚涂")
_2D_HINT_WORDS = ("二维", "2D", "插画", "手绘", "绘画", "平涂")
_LIVE_WORDS = ("照片写实", "真人电影", "实拍", "真人", "电影摄影", "黑色电影", "黑白电影", "港片")


def guess_medium(style_text: str | None) -> str:
    """自定义风格文本 → 媒介（猜不出返回空串）。预设请用 style_medium_kind，按 key 定死更准。"""
    text = _NEGATED.sub("", str(style_text or ""))
    if not text.strip():
        return ""
    if any(w in text for w in _PHYSICAL_WORDS):
        return MEDIUM_PHYSICAL
    if any(w in text for w in ("UE5", "虚幻引擎", "PBR")):
        return MEDIUM_3D_REAL
    if any(w in text for w in _3D_WORDS):
        return MEDIUM_3D_REAL if any(w in text for w in _3D_REAL_WORDS) else MEDIUM_3D
    # 厚涂：三维厚涂上面已判；只写「厚涂」又没有二维 / 插画字样的沿用旧口径当三维（厚涂3D剧集动画一类）
    if "厚涂" in text and not any(w in text for w in _2D_HINT_WORDS):
        return MEDIUM_3D
    if any(w in text for w in _2D_ANIME_WORDS):
        return MEDIUM_2D
    if any(w in text for w in _2D_PAINT_WORDS):
        return MEDIUM_2D_PAINT
    if any(w in text for w in _LIVE_WORDS):
        return MEDIUM_LIVE
    return ""


# 打磨12：没选预设的老项目用 DEFAULT_STYLE（国漫）。这类项目 prod_style 都是 3d，视频那边（官方英文稿 / 快速编译）
# 一律按「3D anime CG」写，定妆图原来却不加锁，GPT 出图常出成二维国漫插画，和视频对不上 → 按三维锁。
# 只认 DEFAULT_STYLE 原文；用户自己写的「国漫风格」这类短词照旧按关键词猜（猜不出就不锁）。
DEFAULT_STYLE_MEDIUM = MEDIUM_3D


def style_medium_kind(style_key: str | None, style_text: str | None = "") -> str:
    """生效风格的媒介：预设按 key 定死，否则按文本关键词猜；默认国漫按三维。"""
    medium = preset_medium(style_key, style_text) or guess_medium(style_text)
    if not medium and not (style_key or "").strip() and _norm(style_text) == _norm(DEFAULT_STYLE):
        return DEFAULT_STYLE_MEDIUM
    return medium


# ---------------------------------------------------------------- 11-25 打磨11：老项目存的旧预设词
# 选预设时前端把预设的正向 / 负向词复制进 config.style_prompt / style_negative；预设后来改了，老项目还用旧词
# （实测「一段治愈短片」定格动画项目改完预设负向词后仍带「无关玩偶化」出图）。这里记下改过的旧版本：
# 存的值等于某个预设的旧版本 → 按当前预设读。用户自己改过的词对不上旧版本，不动。
# 以后再改预设的正向 / 负向词，把改之前的原文追加到这里（前端 comic.ts 同步改）。
PRESET_PROMPT_HISTORY: dict[str, tuple[str, ...]] = {}
PRESET_NEGATIVE_HISTORY: dict[str, tuple[str, ...]] = {
    "stop-motion-animation": ("过分光滑数码表面，无关玩偶化，刻意模糊，低质量，模糊，水印，标志，文字，字幕",),
    "3d-cartoon-miniature": ("真实航拍感，强烈虚化，把人物变成无关玩偶，低质量，模糊，水印，标志，文字，字幕",),
    "ue5-realistic-render": ("过锐贴图，假亮高光，游戏界面，僵硬蜡像肤质，低质量，模糊，水印，标志，文字，字幕",),
    "3d-pbr-realism": ("所有表面一样发亮，过锐纹理，悬浮阴影，低质量，模糊，水印，标志，文字，字幕",),
    "high-definition-3d-realism": ("蜡像皮肤，纹理噪点，镜面泛滥，过度虚化，低质量，模糊，水印，标志，文字，字幕",),
}


def _norm(text: str | None) -> str:
    return " ".join(str(text or "").split())


def _history_key(cfg: dict) -> str:
    """存的词属于哪个预设：先看 style_key，再看正向词是否是某预设（当前或旧版）的原文。"""
    preset = preset_for(cfg.get("style_key"))
    if preset is not None:
        return preset.key
    prompt = _norm(cfg.get("style_prompt"))
    if not prompt:
        return ""
    if prompt in _PRESET_KEY_BY_PROMPT:
        return _PRESET_KEY_BY_PROMPT[prompt]
    for key, olds in PRESET_PROMPT_HISTORY.items():
        if prompt in {_norm(o) for o in olds}:
            return key
    return ""


def upgrade_stored_style(config: dict | None, field: str) -> str:
    """config 里存的 style_prompt / style_negative 是某预设的**旧版本**时返回该预设当前的词，否则返回空串。

    field: "prompt" 或 "negative"。存的就是当前版本、或是用户自己改过的词，都返回空串（调用方照用存的值）。
    """
    cfg = config or {}
    stored = _norm(cfg.get("style_prompt" if field == "prompt" else "style_negative"))
    if not stored:
        return ""
    preset = STYLE_PRESETS.get(_history_key(cfg))
    if preset is None:
        return ""
    current = preset.prompt if field == "prompt" else preset.negative
    history = PRESET_PROMPT_HISTORY if field == "prompt" else PRESET_NEGATIVE_HISTORY
    if stored != _norm(current) and stored in {_norm(o) for o in history.get(preset.key, ())}:
        return current
    return ""


# ---------------------------------------------------------------- 11-25 打磨12：设置弹窗回显「实际生效」的风格词
STYLE_SOURCE_PRESET = "preset"       # 跟随预设（存的就是预设当前原文，或没存、直接用预设）
STYLE_SOURCE_UPGRADED = "upgraded"   # 存的是预设旧版本，出图时自动换成预设最新版
STYLE_SOURCE_CUSTOM = "custom"       # 用户改过
STYLE_SOURCE_DEFAULT = "default"     # 没选预设，用默认国漫
STYLE_SOURCE_NONE = "none"           # 负向词没设置（出图模板用通用清单兜底）


def style_effective_info(config: dict | None, prod_style: str | None = None) -> dict:
    """项目当前生效的风格正向 / 负向词 + 来源，口径与 effective_style / effective_style_negative 完全一致。

    给接口回显用（设置弹窗要显示「实际生效」的值，而不是 config 里存的旧词）。前端 lib/comic.ts 的
    effectiveStyleInfo 是同一套逻辑的副本（接口没带这个字段时前端自己算）。
    """
    cfg = config or {}
    prompt = effective_style(cfg, prod_style)
    negative = effective_style_negative(cfg, prod_style)
    preset = (
        preset_for(cfg.get("style_key")) or _fallback_preset(cfg, prod_style)
        or STYLE_PRESETS.get(_history_key(cfg))  # 没存 key、但正文就是某个预设（或其旧版）
    )
    stored_prompt = str(cfg.get("style_prompt") or "").strip()
    stored_negative = str(cfg.get("style_negative") or "").strip()

    def source(stored: str, field: str, current: str) -> str:
        if stored:
            if upgrade_stored_style(cfg, field):
                return STYLE_SOURCE_UPGRADED
            ref = (preset.prompt if field == "prompt" else preset.negative) if preset is not None else None
            return STYLE_SOURCE_PRESET if ref is not None and _norm(stored) == _norm(ref) else STYLE_SOURCE_CUSTOM
        if field == "prompt":
            return STYLE_SOURCE_PRESET if preset is not None else STYLE_SOURCE_DEFAULT
        return STYLE_SOURCE_PRESET if current else STYLE_SOURCE_NONE

    return {
        "preset_key": preset.key if preset is not None else "",
        "prompt": prompt,
        "negative": negative,
        "prompt_source": source(stored_prompt, "prompt", prompt),
        "negative_source": source(stored_negative, "negative", negative),
        # 和素材出图同一口径：image_prompt 只按生效正文判媒介（不看 style_key）
        "medium": style_medium_kind("", prompt),
    }


# ---------------------------------------------------------------- 11-25 打磨13：公开查找函数 + 老项目旧预设词「落盘同步」
def preset_of_style(style_key: str | None, style_text: str | None = "") -> StylePreset | None:
    """按 style_key 取预设（兼容旧 key）；没有 key 或 key 认不出时，正文恰好是某个预设原文（空白归一）也算。
    h3_official 原来直接读 _PRESET_KEY_BY_PROMPT 私有表，这里给个公开入口。"""
    preset = preset_for(style_key)
    if preset is not None:
        return preset
    return STYLE_PRESETS.get(_PRESET_KEY_BY_PROMPT.get(_norm(style_text), ""))


def strip_negated(text: str | None) -> str:
    """去掉「不要… / 避免… / 不是…」这类否定说法（到下一个逗号为止），判断媒介、日漫关键词前先过一遍。"""
    return _NEGATED.sub("", str(text or ""))


STYLE_SYNC_FIELDS = (("prompt", "style_prompt"), ("negative", "style_negative"))


def stored_style_updates(config: dict | None) -> dict[str, str]:
    """老项目 config 里存的风格词要不要换成预设最新版：返回 {config 字段: 预设当前原文}，不改传入的 config。

    只同步「和该预设某个旧版本原文一致」的（比较前只把连续空白归一，见 upgrade_stored_style）；
    用户改过的、已经是当前版的、空的、认不出属于哪个预设的、属于别的预设的旧词，都不动。
    出图 / 写稿本来就按 effective_style / effective_style_negative 读，会在读的时候自动换新；
    这个函数只是让 config 里存的值也跟上，设置弹窗显示的和实际用的一致。
    正向词换新不会让已出的素材判「需重新生成」：风格 hash 本来就按换新后的生效正文算。
    """
    cfg = config if isinstance(config, dict) else {}
    updates: dict[str, str] = {}
    for field, cfg_key in STYLE_SYNC_FIELDS:  # 两个字段都按「原来的」config 判断属于哪个预设
        current = upgrade_stored_style(cfg, field)
        if current and str(cfg.get(cfg_key) or "") != current:
            updates[cfg_key] = current
    return updates


def sync_stored_style(config: dict | None) -> tuple[dict | None, list[str]]:
    """返回 (同步后的 config, 改了哪些字段)。

    没有要改的返回**原对象**和空列表（调用方据此决定要不要写库）；有改动时返回浅拷贝，原 config 不变
    （SQLAlchemy JSON 列要整体换一个新 dict 才会被当成修改）。config 不是 dict（None、老数据损坏）原样返回。
    """
    if not isinstance(config, dict):
        return config, []
    updates = stored_style_updates(config)
    if not updates:
        return config, []
    synced = dict(config)
    synced.update(updates)
    return synced, list(updates)
