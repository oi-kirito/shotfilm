/**
 * 漫剧工坊的共用常量：新建向导、项目设置、工作台顶栏都用同一套，别再各写一份。
 * 风格数据：原 15 个对齐参考站（aimetis）+ 94 个导入自 SHUO Canvas 风格库，含正向 / 负向提示词与缩略图。
 */

export type ComicStyle = {
  key: string
  label: string
  category: string
  thumb: string
  prompt: string
  negative: string
}

export const RATIOS = ['9:16', '16:9', '1:1', '3:4'] as const

export const STORY_IDEA_LIMIT = 5000

export function storyIdeaError(length: number): string {
  if (!length) return '请先输入故事想法'
  if (length < 2) return '故事想法至少需要 2 个字'
  if (length > STORY_IDEA_LIMIT) return `超出 ${length - STORY_IDEA_LIMIT} 字，请精简或改为上传剧本`
  return ''
}

export function projectRatio(config: Record<string, unknown>): string {
  return String(config.aspect_ratio || config.ratio || '16:9').trim()
}

/** 画幅展示文案：只看 16:9 / 9:16 这种数字分不出横竖屏，
 *  所以前面加个形状、后面写清楚方向。下拉和粗片共用同一份，别再各写一份。 */
const RATIO_TEXT: Record<string, string> = {
  '9:16': '▯ 9:16 · 竖屏',
  '16:9': '▭ 16:9 · 横屏',
  '1:1': '◻ 1:1 · 方形',
  '3:4': '▯ 3:4 · 竖屏',
}
export const ratioLabel = (r: string) => RATIO_TEXT[r] ?? r
export const STYLE_CATEGORIES = ['全部', '真人电影级', '日式动漫', '3D动漫', '2D插画', '风格实验室'] as const

/** 风格库对外分类：真人 / 2D / 3D。STYLE_CATEGORIES 仍保留给旧逻辑（如 prodStyleForStyleKey）。 */
export const STYLE_GROUPS = ['全部', '真人', '2D', '3D'] as const
/** 分类按钮上显示的名字（内部值不变，styleGroupOf / 筛选照旧用「真人」）。真人这一类走「真人仿真版」母提示词。 */
const STYLE_GROUP_LABELS: Record<string, { label: string; title: string; aliases: string[] }> = {
  真人: { label: '仿真人', title: '仿真人 / 真人电影级：AI 仿真人真人写实，定妆图和出片都按真人实拍质感', aliases: ['仿真人', '仿真', '真人', '真人电影级', '写实', '实拍'] },
}
export function styleGroupLabel(group: string): string {
  return STYLE_GROUP_LABELS[group]?.label || group
}
export function styleGroupTitle(group: string): string | undefined {
  return STYLE_GROUP_LABELS[group]?.title
}
/** 搜索词命中整个分类（如搜「仿真人」「真人」列出整类） */
export function styleMatchesQuery(s: ComicStyle, query: string): boolean {
  const q = query.trim()
  if (!q) return true
  if (s.label.includes(q)) return true
  const meta = STYLE_GROUP_LABELS[styleGroupOf(s)]
  return !!meta && meta.aliases.some((a) => a.includes(q) || q.includes(a))
}
const STYLE_GROUP_OVERRIDES: Record<string, string> = {
  'american-graphic-novel': '2D',
  'claymation-stop-motion': '3D',
}
export function styleGroupOf(s: ComicStyle): string {
  if (STYLE_GROUP_OVERRIDES[s.key]) return STYLE_GROUP_OVERRIDES[s.key]
  if (s.category === '真人电影级') return '真人'
  if (s.category === '3D动漫') return '3D'
  return '2D'
}
export function inStyleGroup(s: ComicStyle, group: string): boolean {
  return group === '全部' || styleGroupOf(s) === group
}

export const STYLE_PRESETS: ComicStyle[] = [
  {
    key: 'cinematic-realism',
    label: '电影级写实',
    category: '真人电影级',
    thumb: '/comic-styles/cinematic-realism.webp',
    prompt: '电影级照片写实感，真人电影剧照质感，自然的人体比例，真实皮肤纹理，符合叙事动机的光线，35毫米镜头，浅景深，细腻胶片颗粒，体积感氛围，专业电影调色，真实可信的场景美术设计，克制而自然的情绪表演，高端电影画面',
    negative: '卡通，动漫，三维渲染感，塑料皮肤，过度磨皮，过度锐化，低质量，模糊，水印，标志，文字，字幕，畸形手部，多余手指',
  },
  {
    key: 'classic-film-noir',
    label: '经典黑色电影',
    category: '真人电影级',
    thumb: '/comic-styles/classic-film-noir.webp',
    prompt: '经典黑白黑色电影风格，低调布光，强烈明暗对照，深重阴影，湿润路面的反光，百叶窗投射的条纹阴影，烟雾弥漫的氛围，复古胶片颗粒，戏剧化剪影，压抑的都市夜色，紧张的电影构图',
    negative: '明亮日光，彩色调色板，平淡光线，欢快氛围，光滑的三维质感，卡通，动漫，低对比度，水印，标志，文字，字幕，模糊',
  },
  {
    key: 'japanese-film-look',
    label: '日式胶片风格',
    category: '真人电影级',
    thumb: '/comic-styles/japanese-film-look.webp',
    prompt: '日式真人电影质感，安静的自然主义，柔和的阴天日光，低饱和色彩，温和对比度，真实的日常生活场景，细腻胶片颗粒，克制的构图，情绪静止感，带有生活痕迹的细节，季节氛围，含蓄的电影化取景',
    negative: '过度戏剧化的光线，好莱坞大片感，霓虹赛博朋克，高饱和度，光泽商业渲染感，动漫，卡通，三维质感，过度虚化，文字，标志，水印',
  },
  {
    key: 'hong-kong-cinema',
    label: '港片风格',
    category: '真人电影级',
    thumb: '/comic-styles/hong-kong-cinema.webp',
    prompt: '港片电影氛围，密集的都市街道，湿润柏油路，霓虹招牌，钠蒸气路灯，手持摄影的动感，戏剧化逆光，烟雾缭绕的巷道氛围，富有表现力的近距离构图，粗粝而浪漫的情绪张力，20世纪90年代都市电影色彩，电影化运动模糊',
    negative: '干净的未来城市，空旷街道，无菌感棚拍光线，粉彩童话风，动漫，卡通，光泽三维质感，低质量，模糊，水印，标志，可读文字，字幕',
  },
  {
    key: 'symmetrical-fairy-tale',
    label: '对称童话电影',
    category: '真人电影级',
    thumb: '/comic-styles/symmetrical-fairy-tale.webp',
    prompt: '对称式电影构图，居中的人物取景，粉彩色彩，复古场景美术设计，平视正面摄影机角度，精心排列的道具，童话书般的真人电影场景，奇幻而冷面克制的氛围，复古服装细节，干净的几何化布景，柔和漫射光',
    negative: '混乱构图，手持纪实感，粗粝黑暗，恐怖氛围，高饱和霓虹，动漫，卡通，三维玩具质感，文字，标志，水印，模糊',
  },
  {
    key: 'warm-hand-drawn-anime',
    label: '温暖手绘动画',
    category: '日式动漫',
    thumb: '/comic-styles/warm-hand-drawn-anime.webp',
    prompt: '温暖手绘动画电影质感，绘画感水彩背景，柔和赛璐璐着色角色，温柔自然光，细节丰富且有生活气息的环境，奇幻冒险氛围，有机自然的形状，温暖大地色调，手工插画纹理，富有情感的绘本氛围',
    negative: '照片写实，生硬的三维渲染，计算机生成的塑料质感，粗粝写实风，恐怖感，低质量，模糊，水印，标志，文字，字幕，畸形手部',
  },
  {
    key: 'modern-cel-anime',
    label: '现代赛璐璐日漫',
    category: '日式动漫',
    thumb: '/comic-styles/modern-cel-anime.webp',
    prompt: '现代赛璐璐日式动漫，干净利落的线稿，富有表现力的眼睛，清晰锐利的剪影，鲜艳但受控的色彩，细节丰富的人物设计，电影化动漫背景，精致的主视觉构图，动态且易读的姿势，锐利的光影点缀，高质量二维动画剧照',
    negative: '照片写实，欧美卡通，三维渲染，水彩模糊感，浑浊色彩，低细节，解剖结构变形，多余手指，文字，标志，水印',
  },
  {
    key: 'retro-urban-anime',
    label: '八九十年代都市日漫',
    category: '日式动漫',
    thumb: '/comic-styles/retro-urban-anime.webp',
    prompt: '20世纪80至90年代日本都市动漫，复古赛璐璐动画，手绘城市背景，模拟胶片颗粒，成熟的人物比例，时髦复古服饰，夜都市灯光，干净墨线，柔和喷枪高光，戏剧性与优雅兼具的姿态，怀旧电视动漫画面',
    negative: '现代数字动漫的光泽感，Q版，三维渲染，照片写实，极度变形，过度可爱，低质量，模糊，文字，标志，水印，对话气泡',
  },
  {
    key: 'stylish-action-anime',
    label: '时尚战斗日漫',
    category: '日式动漫',
    thumb: '/comic-styles/stylish-action-anime.webp',
    prompt: '时尚感战斗日漫，高挑优雅的人物比例，锐利黑色墨线，高对比度图形化构图，时尚街头服饰，强烈的黑白平衡，灵性能量光环，干净的留白，动态姿势，都市超自然氛围，精致的人物剪影',
    negative: '照片写实，三维渲染，可爱Q版风格，柔和水彩，杂乱背景，照搬现有角色，标志，文字，水印，模糊，畸形手部，多余手指',
  },
  {
    key: 'high-quality-3d-animation',
    label: '高质感3D动画',
    category: '3D动漫',
    thumb: '/comic-styles/high-quality-3d-animation.webp',
    prompt: '高品质长篇动画电影式三维动画，风格化的高质量三维动画，富有表现力的圆润角色设计，讨喜的形状语言，温暖电影光线，丰富的色彩设计，柔和的次表面皮肤散射，细节丰富但友好的环境，精致的动画渲染，清晰的情绪叙事，家庭冒险氛围',
    negative: '照片写实，扁平二维绘画，低模模型，恐怖氛围，诡异不自然的脸，粗糙纹理，塑料玩具质感，低质量，模糊，文字，标志，水印',
  },
  {
    key: 'american-graphic-novel',
    label: '美漫图像小说',
    category: '2D插画',
    thumb: '/comic-styles/american-graphic-novel.webp',
    prompt: '美式图像小说风格，粗重墨线轮廓，强烈的英雄式剪影，半色调网点阴影，戏剧化分格构图，充满动感的动作取景，高对比度电影光线，细节丰富的城市背景，鲜明的色块与强烈点缀色，印刷纸张纹理，富有表现力的面部，充满能量的透视，高级封面插画构图',
    negative: '已知超级英雄服装，受版权保护的徽章，照片写实，柔和水彩，模糊，三维渲染，低饱和色彩，对话气泡，字幕，可读文字，标志，水印，解剖结构变形，可爱卡通',
  },
  {
    key: 'painterly-3d-series',
    label: '厚涂3D剧集动画',
    category: '3D动漫',
    thumb: '/comic-styles/painterly-3d-series.webp',
    prompt: '厚涂三维剧集动画风格，风格化的写实比例，手绘纹理叠加，笔触感明暗塑造，戏剧化轮廓光，粗粝都市奇幻氛围，富有表现力的棱角脸部设计，电影化色彩对比，丰富的材质纹理，情绪化近景构图，高级成人动画质感',
    negative: '可爱的合家欢卡通，光滑塑料三维质感，扁平赛璐璐日漫着色，真人照片写实，低模，过度饱和色彩，文字，标志，水印，模糊，照搬现有角色',
  },
  {
    key: 'dark-fantasy-illustration',
    label: '暗黑奇幻插画',
    category: '风格实验室',
    thumb: '/comic-styles/dark-fantasy-illustration.webp',
    prompt: '暗黑奇幻插画，戏剧化明暗对照，古老遗迹，魔法迷雾，华丽服饰细节，压抑的色彩氛围，绘画笔触，史诗感氛围，神秘逆光，高细节奇幻概念艺术，庄严肃穆的英雄气质',
    negative: '可爱卡通，明亮欢快的色彩，现代城市，科幻霓虹，平淡光线，低细节，模糊，文字，标志，水印，照搬现有奇幻角色',
  },
  {
    key: 'oriental-ink-fantasy',
    label: '东方水墨奇幻',
    category: '风格实验室',
    thumb: '/comic-styles/oriental-ink-fantasy.webp',
    prompt: '东方水墨奇幻插画，流动的水墨晕染，宣纸纹理，优雅的笔墨线条，雾气笼罩的山峦，诗意留白，含蓄的矿物色点缀，古装剪影，空灵氛围，精致典雅的构图',
    negative: '西方中世纪奇幻，赛博朋克，光泽三维质感，照片写实，厚重漫画轮廓，过度饱和色彩，低质量，模糊，文字，标志，水印',
  },
  {
    key: 'claymation-stop-motion',
    label: '黏土定格动画',
    category: '风格实验室',
    thumb: '/comic-styles/claymation-stop-motion.webp',
    prompt: '黏土定格动画微缩风格，手工制作的角色，具有触感的黏土纹理，微型实景布景，柔和棚拍光线，带有魅力的手工瑕疵，浅景深，手工制作的道具，富有童趣的实体动画质感，温馨绘本氛围',
    negative: '真人照片写实，光泽塑料三维渲染，扁平二维动漫，硬质塑料玩具感，恐怖娃娃质感，低质量，模糊，文字，标志，水印',
  },
  // ---- 以下 94 个来自 SHUO Canvas 安装包风格库，11-24 导入；缩略图同名拷自 images/story-styles
  {
    key: 'retro-atomic-punk',
    label: '复古科幻原子朋克',
    category: '真人电影级',
    thumb: '/comic-styles/retro-atomic-punk.webp',
    prompt: '真人实拍质感，复古未来主义设计语言，圆润流线造型与精密机械细节；奶油白、薄荷绿和暖橙色搭配，明亮日光与柔和阴影，搪瓷、拉丝金属和玻璃呈现真实反射；构图开阔有序，细腻胶片颗粒与轻微褪色营造乐观奇想',
    negative: '卡通，动漫，三维渲染感，霓虹赛博配色，廉价塑料质感，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'palace-intrigue-cool',
    label: '宫斗权谋冷峻风格',
    category: '真人电影级',
    thumb: '/comic-styles/palace-intrigue-cool.webp',
    prompt: '真人电影摄影，低饱和青黑与灰蓝为主，少量暗金和暖色光源点缀；低调侧光刻画面部与空间层次，保留丝织物、木石和金属的细腻纹理；轴线构图、层层框景与人物间距强化秩序和压迫感，神情克制',
    negative: '卡通，动漫，三维渲染感，艳丽影楼色调，过度柔焦，夸张表情，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'domestic-suspense-cool',
    label: '国产悬疑冷调',
    category: '真人电影级',
    thumb: '/comic-styles/domestic-suspense-cool.webp',
    prompt: '真人写实悬疑电影质感，低饱和青灰色调，克制冷光与局部暖光形成对比；阴影保留细节，人物肤质、服装与环境材质自然真实；构图强调遮挡、纵深和留白，局部浅景深制造未知感，画面沉静而紧张',
    negative: '卡通，动漫，三维渲染感，过度磨皮，艳丽配色，夸张特效，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'ancient-romance-soft-light',
    label: '古偶唯美柔光',
    category: '真人电影级',
    thumb: '/comic-styles/ancient-romance-soft-light.webp',
    prompt: '真人唯美影视摄影，粉白、浅青与温润暖色协调搭配；柔和逆光、轻薄轮廓光与细腻散景塑造通透肤质，保留发丝、织物和饰品纹理；构图舒展，前后景自然分层，气氛温柔浪漫，柔焦仅作用于高光和背景',
    negative: '卡通，动漫，三维渲染感，面部失真，泛白过曝与全画面粉色滤镜，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'japanese-youth-film',
    label: '日式青春胶片',
    category: '真人电影级',
    thumb: '/comic-styles/japanese-youth-film.webp',
    prompt: '真人青春电影摄影，清淡青绿与柔暖肤色，明亮自然光、轻微高光晕染和细小胶片颗粒；衣料与日常环境保留真实触感，构图留出空气感和适度负空间，人物姿态自然，呈现清新、怀旧与微妙情绪',
    negative: '卡通，动漫，三维渲染感，高饱和糖果色，商业广告式磨皮，过强锐化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'japanese-natural-life',
    label: '日式生活自然',
    category: '真人电影级',
    thumb: '/comic-styles/japanese-natural-life.webp',
    prompt: '真人生活流摄影，米白、木色和低饱和绿色，窗光与环境漫射光柔和均匀；真实皮肤、棉麻、木材和陶器呈现朴素细节，平视构图、稳定空间关系和适度景深保留生活痕迹，气氛安静松弛',
    negative: '卡通，动漫，三维渲染感，戏剧性追光，刻意豪华布景，过重胶片滤镜，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'japanese-showa-film',
    label: '日式昭和电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/japanese-showa-film.webp',
    prompt: '真人日式怀旧电影摄影，以昭和后期彩色胶片观感为视觉参考，暖米黄、褪色橄榄绿与柔和棕红协调；温润钨丝灯和自然窗光，适度胶片颗粒、柔和高光晕染与中等反差，暗部保留层次；皮肤、棉布、木材与玻璃呈现真实使用质感，平视构图和较深景深营造朴素含蓄的生活气息',
    negative: '卡通，动漫，三维渲染感，重度泛黄，做旧刮痕，现代霓虹，擅自添加年代道具，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'korean-urban-soft-light',
    label: '韩剧都市柔光',
    category: '真人电影级',
    thumb: '/comic-styles/korean-urban-soft-light.webp',
    prompt: '真人都市剧摄影，干净的米白、浅灰与柔暖肤色，柔和主光搭配自然逆光和轻盈散景；皮肤细腻但保留纹理，服装与室内材质精致真实，人物关系构图清晰、空间明亮通透，营造亲密与温柔感',
    negative: '卡通，动漫，三维渲染感，网红滤镜，塑料肤质，高光大面积溢出，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'domestic-urban-realism',
    label: '国产都市写实',
    category: '真人电影级',
    thumb: '/comic-styles/domestic-urban-realism.webp',
    prompt: '真人现实题材摄影，中性低饱和色彩与自然肤色，按环境呈现窗光、室内灯光与日夜差异；保留衣物褶皱、家具磨损和生活杂物的真实层次，平视视角与适度景深突出人物关系，画面朴实可信',
    negative: '卡通，动漫，三维渲染感，奢华广告感，统一冷蓝滤镜，过度美化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'wuxia-realistic-cinematography',
    label: '武侠江湖写实摄影风格',
    category: '真人电影级',
    thumb: '/comic-styles/wuxia-realistic-cinematography.webp',
    prompt: '真人实景电影摄影，沉稳的墨绿、灰褐与自然暖光；侧逆光和薄雾呈现山水空间层次，皮肤、布料、木石与兵器材质真实，远景突出环境尺度、近景保留动作姿态与力量感，气氛苍茫克制',
    negative: '卡通，动漫，三维渲染感，玄幻光效，漂浮饰物，游戏角色质感，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'nineties-realistic-film',
    label: '90年代写实电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/nineties-realistic-film.webp',
    prompt: '真人纪实电影摄影，略褪色的灰绿、土黄与暖肤色，中等反差、自然光和细腻胶片颗粒；保留皮肤与物件使用痕迹，平视构图和较深景深呈现人物与环境关系，画面朴素、含蓄且有生活重量',
    negative: '卡通，动漫，三维渲染感，数码锐化，刻意泛黄做旧，时尚广告式照明，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-narrative-film',
    label: '复古叙事电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/retro-narrative-film.webp',
    prompt: '真人叙事电影摄影，浓郁而克制的棕褐、暗绿与暖金色；窗光和局部灯光塑造明暗层次，细腻颗粒、柔和高光与真实织物木材质感，前景框景和人物视线形成叙事重心，气氛内敛沉静',
    negative: '卡通，动漫，三维渲染感，统一怀旧黄滤镜，过黑阴影，无关复古物件，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-classic-hollywood',
    label: '美式复古好莱坞',
    category: '真人电影级',
    thumb: '/comic-styles/american-classic-hollywood.webp',
    prompt: '真人经典电影摄影，饱满但不过艳的深红、墨绿和香槟金；精致主光、轮廓光与层次分明的柔影突出人物，丝缎、皮革和金属保留优雅光泽；构图严谨，人物姿态与空间调度清晰，呈现华丽而庄重的戏剧感',
    negative: '卡通，动漫，三维渲染感，现代商业大片的重度蓝橙调色，廉价舞台追光，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'neon-cyber-cinema',
    label: '霓虹赛博电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/neon-cyber-cinema.webp',
    prompt: '真人科幻电影摄影，深蓝青色基底与品红、红色霓虹形成局部对照；有来源的发光与真实反射照亮人物，金属、玻璃和潮湿表面呈现精细质感，空间层叠、光影切割与浅景深营造疏离和未来感',
    negative: '卡通，动漫，三维渲染感，满屏荧光，无意义发光线条与塑料游戏质感，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'nineties-chinese-rural-film',
    label: '90年代中国农村电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/nineties-chinese-rural-film.webp',
    prompt: '真人乡土纪实摄影，土黄、灰褐与低饱和草绿，质朴日光和室内昏暖环境光；粗布、木材、土石与皮肤呈现自然纹理，细腻胶片颗粒、宽松构图和较深景深保留生活空间，气氛厚重而平实',
    negative: '卡通，动漫，三维渲染感，美化成田园广告，浓重橙黄滤镜，刻意贫困符号，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-warm-blue-glow',
    label: '中式暖调蓝辉风格',
    category: '真人电影级',
    thumb: '/comic-styles/chinese-warm-blue-glow.webp',
    prompt: '真人东方幻想电影摄影，琥珀暖光与清透月蓝光形成冷暖层次；柔和辉光只围绕实际光源，木石、织物与金属保留真实细节，前景、人物和远景渐次分层，构图含蓄留白，呈现温润而幽静的诗意',
    negative: '卡通，动漫，三维渲染感，过量蓝色光晕，全景发光，游戏特效堆叠，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'old-industrial-cinema',
    label: '老式工业影视风格',
    category: '真人电影级',
    thumb: '/comic-styles/old-industrial-cinema.webp',
    prompt: '真人复古工业电影摄影，烟灰、锈褐与暗黄，局部钨丝灯暖光和斜射窗光形成厚重明暗；金属磨损、油渍、粗糙织物与空气微尘真实可见，纵深构图强调机械结构和劳动痕迹，适量胶片颗粒',
    negative: '卡通，动漫，三维渲染感，洁净科幻表面，夸张锈蚀，满屏蒸汽，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'japanese-black-white-film',
    label: '日本黑白胶片摄影风格',
    category: '真人电影级',
    thumb: '/comic-styles/japanese-black-white-film.webp',
    prompt: '真人黑白胶片摄影，细腻灰阶、中等反差与柔和自然光，深黑和亮白均保留纹理；人物、木石和织物以明度与质感区分，平视构图、几何框景和安静留白强调人物与空间关系，呈现克制诗意',
    negative: '卡通，动漫，三维渲染感，彩色残留，灰阶扁平，粗重脏点，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'korean-cool-minimal-film',
    label: '韩国冷淡风电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/korean-cool-minimal-film.webp',
    prompt: '真人极简电影摄影，灰白、冷青与淡肤色，均匀漫射光和低饱和中低反差；皮肤及室内材质真实而克制，几何构图、空旷留白与人物距离制造疏离感，画面冷静清洁',
    negative: '卡通，动漫，三维渲染感，浓烈霓虹，浪漫柔光，过度压暗，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'wilderness-film',
    label: '荒野电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/wilderness-film.webp',
    prompt: '真人自然环境电影摄影，岩褐、沙金与低饱和天空色，按时段呈现真实日光与硬朗阴影；风化岩石、尘土、皮革和衣料具有粗粝触感，广阔空间与小比例人物形成尺度对照，近景仍保留面部细节，气氛苍茫孤寂',
    negative: '卡通，动漫，三维渲染感，旅游明信片色彩，过度锐化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'orange-yellow-film',
    label: '橙黄色电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/orange-yellow-film.webp',
    prompt: '真人暖调电影摄影，以琥珀橙、赭黄与温暖肤色为主，柔和高光与较深阴影建立层次；皮肤、衣料和环境保持真实纹理，暖色主光与中性暗部平衡，构图简洁、主体突出，呈现炽热或怀旧气氛',
    negative: '卡通，动漫，三维渲染感，全画面黄色覆盖，肤色发橙，高光烧白，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-war-film',
    label: '复古战争电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/retro-war-film.webp',
    prompt: '真人历史题材电影摄影，军绿、泥褐与铅灰，低饱和色彩、粗粝胶片颗粒和自然硬光；布料、金属、泥土与磨损痕迹真实，纵深构图突出环境压力与人物处境，灰暗但主体可辨，呈现沉重纪实感',
    negative: '卡通，动漫，三维渲染感，英雄海报式追光，游戏特效，擅自增加战斗或伤亡，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'horror-film',
    label: '恐怖电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/horror-film.webp',
    prompt: '真人恐怖电影摄影，低饱和墨绿、冷灰与暗褐，有来源的微弱灯光和大片但有细节的暗部；皮肤、墙面与织物呈现真实质感，门框式遮挡、负空间和深处暗影形成不安，主体轮廓与神情可辨',
    negative: '卡通，动漫，三维渲染感，无依据的血腥，怪物，扭曲人脸，全黑画面，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-film-cinematography',
    label: '复古电影摄影风格',
    category: '真人电影级',
    thumb: '/comic-styles/retro-film-cinematography.webp',
    prompt: '真人胶片摄影质感，柔和暖中性色、细密颗粒与轻微高光晕染；温和反差、自然肤色和真实材质反射，经典平衡构图与前后景分层，呈现清晰而不过锐的光学镜头感，气氛沉稳有年代韵味',
    negative: '卡通，动漫，三维渲染感，刮痕脏污叠层，严重色偏，虚假老照片边框，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-retro-weird-cinema',
    label: '美式复古怪异影视风格',
    category: '真人电影级',
    thumb: '/comic-styles/american-retro-weird-cinema.webp',
    prompt: '真人怪诞电影摄影，浓郁暗红、墨绿与暖黄，局部硬光和不对称阴影塑造戏剧层次；皮肤、丝绒、木材与玻璃质感真实，略带失衡的构图、过于规整的空间和人物距离营造异样感，细腻胶片颗粒',
    negative: '卡通，动漫，三维渲染感，夸张怪物，肢体畸变，随意改变现实规则，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'absurd-high-key-white-film',
    label: '荒诞高调白色色调电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/absurd-high-key-white-film.webp',
    prompt: '真人高调电影摄影，白、象牙色与极浅灰主导，宽大柔光和微弱阴影保留白色物体层次；肤色自然，光滑与粗糙材质通过细节区分，秩序严整的构图与空旷留白营造洁净而陌生的荒诞感',
    negative: '卡通，动漫，三维渲染感，大面积过曝，人物融入背景，无依据的超现实物件，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'high-quality-animation-render',
    label: '高品质动画渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/high-quality-animation-render.webp',
    prompt: '精致三维动画电影画面，造型适度概括、比例统一，丰富而协调的色彩与自然肤色；柔和全局光、细腻轮廓光和有层次的阴影，发丝、织物与环境材质具有可信体积，构图突出表情与情绪',
    negative: '真人照片混入，僵硬表情，廉价塑料高光，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'stylized-3d-render',
    label: '3D风格化渲染',
    category: '3D动漫',
    thumb: '/comic-styles/stylized-3d-render.webp',
    prompt: '风格化三维画面，以清晰轮廓、简化几何和适度夸张比例建立统一造型；有限主色与明确冷暖关系，柔和面光和干净体积阴影，材质保留重点纹理、减少微小噪点，构图强调形状节奏和主体辨识度',
    negative: '照片写实细节，杂乱贴图，互不一致的造型，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'blue-orange-cinema',
    label: '蓝橙色调影视风格',
    category: '真人电影级',
    thumb: '/comic-styles/blue-orange-cinema.webp',
    prompt: '真人电影摄影，冷蓝青暗部与暖橙主光形成互补，肤色维持自然、饱和度克制；方向明确的光源、柔和高光滚降与真实材质反射，人物和背景通过冷暖及明度分离，构图层次清晰，气氛鲜明而稳重',
    negative: '卡通，动漫，三维渲染感，橙色人脸，全景青蓝覆盖，无来源彩光，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'industrial-film',
    label: '工业电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/industrial-film.webp',
    prompt: '真人工业题材电影摄影，钢灰、冷蓝与中性肤色，硬朗方向光搭配环境漫射光；金属、混凝土和玻璃呈现真实粗糙度与反射，重复线条、对称结构和深远透视强调体量与秩序，空间厚重、主体清晰',
    negative: '卡通，动漫，三维渲染感，过度做旧，满屏烟尘，霓虹科幻化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-economic-boom',
    label: '美式经济上行风格',
    category: '真人电影级',
    thumb: '/comic-styles/american-economic-boom.webp',
    prompt: '真人繁荣时代影视质感，奶油白、暖金、酒红与清透蓝色协调，明亮柔光和精致轮廓光；皮革、玻璃、织物与金属呈现克制光泽，构图开阔有序、人物姿态舒展，细腻胶片颗粒营造乐观自信的视觉气质',
    negative: '卡通，动漫，三维渲染感，奢侈品广告堆砌，金色滤镜，擅自改变角色财富身份，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'nineties-hong-kong-film',
    label: '90年代港片风格',
    category: '真人电影级',
    thumb: '/comic-styles/nineties-hong-kong-film.webp',
    prompt: '真人港式胶片电影摄影，浓郁红绿、暖黄灯光与冷色暗部形成鲜明对照；真实肤质、环境反射和细密颗粒，适量高光晕染，紧凑框景与多层纵深突出人物关系，呈现鲜活而粗粝的城市气息',
    negative: '卡通，动漫，三维渲染感，过量霓虹，数码过锐，统一黄色怀旧滤镜，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'technology-film',
    label: '科技感电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/technology-film.webp',
    prompt: '真人科技电影摄影，冷白、银灰与低饱和蓝色，干净定向光和清晰但柔和的镜面反射；金属、玻璃与高精度表面细节可信，几何构图、明确透视和明暗分层体现精密与理性，肤色自然',
    negative: '卡通，动漫，三维渲染感，满屏发光线路，虚构界面文字，把所有道具改成未来设备，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'suspense-film',
    label: '悬疑电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/suspense-film.webp',
    prompt: '真人悬疑电影摄影，克制中性色与局部暖色，方向性侧光、明暗分割和有细节的阴影；皮肤与环境材质真实，前景遮挡、画外留白和层叠框景引导视线，关键主体清晰、背景信息有所保留，气氛紧张含蓄',
    negative: '卡通，动漫，三维渲染感，固定冷蓝滤镜，恐怖怪物，刻意血腥，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'greek-myth-film',
    label: '希腊神话电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/greek-myth-film.webp',
    prompt: '真人史诗电影摄影，象牙白、石灰色、古金与海蓝，宏阔自然光和有力度的雕塑式侧光；石材、金属、皮革与织物具有厚重真实质感，庄严构图和人物环境尺度对比体现神话般气势',
    negative: '卡通，动漫，三维渲染感，游戏盔甲质感，滥用神光，擅自给人物增加神祇身份或神话道具，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-retro-cinema',
    label: '美式复古影视风格',
    category: '真人电影级',
    thumb: '/comic-styles/american-retro-cinema.webp',
    prompt: '真人复古生活题材摄影，暖棕、暗红与略褪色的青绿，钨丝灯暖光和自然窗光平衡；柔和镜头质感、细密胶片颗粒，真实肤质与物件使用痕迹，平衡构图强调人与生活空间，气氛温厚怀旧',
    negative: '卡通，动漫，三维渲染感，豪华好莱坞舞台感，浓重黄滤镜，额外添加年代符号，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'hollywood-black-white-film',
    label: '好莱坞黑白电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/hollywood-black-white-film.webp',
    prompt: '真人黑白经典电影摄影，浓黑、亮白和丰富灰阶，戏剧性主光与轮廓光塑造立体人物；皮肤、丝缎、金属和玻璃通过高光及纹理区分，几何阴影、对角线和前景框景形成紧凑叙事构图，细腻胶片颗粒',
    negative: '卡通，动漫，三维渲染感，残留彩色，死黑暗部，灰阶平淡，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-cartoon-miniature',
    label: '3D卡通微缩景观',
    category: '3D动漫',
    thumb: '/comic-styles/3d-cartoon-miniature.webp',
    prompt: '三维微缩模型画面，圆润概括造型与统一小比例尺度，清新协调的色彩；柔和棚光、细腻接触阴影和哑光树脂木纸质感，略高视点与适度移轴景深营造可触摸的模型感，主体细节清晰',
    negative: '真实航拍感，强烈虚化，真人照片，真人演员，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'western-3d-cartoon-painting',
    label: '3D西方卡通风格的绘制',
    category: '3D动漫',
    thumb: '/comic-styles/western-3d-cartoon-painting.webp',
    prompt: '三维体积与手绘表面结合的卡通画面，形体圆润、轮廓鲜明、比例适度夸张；暖色主调与清晰色块关系，柔和定向光，材质呈现手绘纹理和少量笔触，构图简洁、表情自然生动',
    negative: '纯照片质感，过度光滑表面，二维三维媒介混杂，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'western-stylized-3d',
    label: '欧美风格化3D渲染',
    category: '3D动漫',
    thumb: '/comic-styles/western-stylized-3d.webp',
    prompt: '风格化三维影视画面，鲜明轮廓、块面转折与富于个性的比例，控制饱和度的互补配色；有力度的主光、轮廓光与体积阴影，粗糙度和材质分区清晰，构图强调动态形状与视线重心',
    negative: '写实人脸配卡通身体，杂乱纹理，廉价玩具高光，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-digital-sculpture',
    label: '3D数字雕刻风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-digital-sculpture.webp',
    prompt: '三维数字雕塑质感，准确形体结构、清晰体块和有节制的雕刻细节；石灰、青铜或中性单色按对象选择并统一，柔和侧光与接触阴影突出浮雕层次，稳定构图展示轮廓和体积',
    negative: '多种材质随意拼接，表面噪点，让人物无依据地变成雕像道具，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'anime-concept-art',
    label: '二次元概念艺术风格',
    category: '2D插画',
    thumb: '/comic-styles/anime-concept-art.webp',
    prompt: '二维动漫概念绘画，清晰线稿、概括色块与细腻局部绘制结合，协调冷暖配色；以绘画明暗和少量边缘光塑造空间，服装与道具细节集中在视觉重点，轮廓干净、构图富于叙事层次',
    negative: '照片质感，三维渲染感，三维塑料光泽，照片拼贴，无意义装饰堆砌，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-3d-hd-render',
    label: '3D国风高清渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/chinese-3d-hd-render.webp',
    prompt: '精致国风三维画面，东方审美的流畅轮廓、温润面部和克制造型；青绿、米白与淡金协调搭配，柔和自然光与细腻阴影，发丝、丝织、玉石和木材保留真实纹理，构图雅致留白、层次清楚',
    negative: '过浓妆面，金属塑料化，无关仙侠装饰，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'purple-tone-film',
    label: '紫色色调电影风格',
    category: '真人电影级',
    thumb: '/comic-styles/purple-tone-film.webp',
    prompt: '真人电影摄影，以深紫、灰紫与低饱和蓝色建立背景色调，少量暖色平衡肤色；柔和侧光和局部轮廓光分离主体，材质反射自然，层次构图与细腻散景营造神秘梦幻感',
    negative: '卡通，动漫，三维渲染感，紫色覆盖人脸，满屏荧光，无来源的发光特效，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-3d-cartoon-game-art',
    label: '3D美式卡通游戏美术',
    category: '3D动漫',
    thumb: '/comic-styles/american-3d-cartoon-game-art.webp',
    prompt: '三维卡通游戏美术画面，夸张但一致的比例、强烈剪影与简洁体块，鲜明主色和功能清晰的配色分区；干净主光、轮廓光与手绘质感纹理，材质概括且体积可信，构图突出人物及道具辨识度',
    negative: '游戏界面，属性文字，复杂写实噪点，无关装备，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-blind-box-paint',
    label: '3D盲盒涂装风',
    category: '3D动漫',
    thumb: '/comic-styles/3d-blind-box-paint.webp',
    prompt: '三维潮玩模型质感，圆润紧凑形体与统一夸张比例，清爽配色和边界整洁的涂装色块；柔和棚光、哑光树脂与局部亮面细节，接触阴影明确，简洁构图突出轮廓及表情',
    negative: '包装盒，商业标识，过强塑料反光，擅自幼化角色年龄，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'anime-2d-on-3d',
    label: '动漫二渲二风格',
    category: '3D动漫',
    thumb: '/comic-styles/anime-2d-on-3d.webp',
    prompt: '三维形体呈现二维动漫观感，干净描边、平涂色块与分级赛璐璐阴影；协调动漫配色，以明确光向和少量高光表现体积，材质通过色块及线条区分，透视稳定、构图具有动画镜头感',
    negative: '照片纹理，渐变塑料光泽，线条粗细失控，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'surreal-3d-render',
    label: '超现实3D渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/surreal-3d-render.webp',
    prompt: '三维超现实画面，形体与材质渲染精确，柔和粉彩或冷暖对照形成陌生感；真实反射、折射和细腻阴影，空旷构图与特别的空间比例营造梦境气氛，视觉重心清晰，超现实变形仅用于剧本明确允许的对象',
    negative: '随机添物，人物肢体畸变，破坏既定空间关系，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'ue5-realistic-render',
    label: 'UE5写实渲染',
    category: '3D动漫',
    thumb: '/comic-styles/ue5-realistic-render.webp',
    prompt: '写实三维电影画面，真实尺度、准确透视和丰富而克制的环境细节；自然色彩、可信全局光、柔和反射与空气透视，皮肤、金属、织物及石材呈现细腻粗糙度差异，电影式前后景分层',
    negative: '真人实拍照片感，过锐贴图，假亮高光，游戏界面，僵硬蜡像肤质，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-3d-cinematic-render',
    label: '国风3D高清渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/chinese-3d-cinematic-render.webp',
    prompt: '国风三维电影画面，形体精细、姿态舒展，沉稳青黛与温暖金色形成对照；层次主光、柔和逆光和适度空气透视，发丝、织物、木石与饰品材质真实，宏阔空间和含蓄留白结合，呈现庄重诗意',
    negative: '满屏仙光，过度装饰，把普通场景改成神话世界，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-cartoon-render',
    label: '3D卡通渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-cartoon-render.webp',
    prompt: '三维卡通画面，简洁圆润体块、清晰轮廓与一致比例，明快但协调的色彩；柔和主光和清楚体积阴影，材质以干净色面和少量细节区分，构图突出表情与动作，气氛轻松易读',
    negative: '真实照片肤质，过量纹理，强烈镜面反光，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-cartoon-3d-render',
    label: '美国卡通3D渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/american-cartoon-3d-render.webp',
    prompt: '美式三维卡通影视画面，鲜明面部结构、适度夸张表情与富有个性的剪影；温暖主色搭配清爽辅助色，柔和主光与清晰轮廓光，细腻但概括的皮肤、毛发和织物质感，构图强调人物互动与喜剧情绪',
    negative: '僵硬笑容，写实照片混入，夸张比例损害角色辨识度，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-thick-paint',
    label: '3D厚涂风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-thick-paint.webp',
    prompt: '三维体积结合厚涂绘画表面，明显块面转折、丰富笔触与重点细节；沉稳而有层次的冷暖配色，绘画式主光和厚重阴影，材质通过笔触方向及色面表现，构图强调形体与情绪重心',
    negative: '光滑塑料感，照片纹理，笔触噪点遮住面部，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-pbr-realism',
    label: '3D真实感PBR渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-pbr-realism.webp',
    prompt: '真实感三维画面，准确比例和可信物理材质，色彩自然中性；皮肤、金属、玻璃、织物的粗糙度、反射与透光符合材质特征，光源明确、全局光和接触阴影自然，构图及景深服从对象展示',
    negative: '真人实拍照片感，所有表面一样发亮，过锐纹理，悬浮阴影，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-game-render',
    label: '3D游戏渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-game-render.webp',
    prompt: '精致三维游戏过场画面，清楚的角色剪影、结构可信的环境和有节制的细节密度；协调冷暖色、方向明确的主光和轮廓光，材质区分清晰，透视稳定、构图重心明确，呈现沉浸式空间感',
    negative: '游戏界面，数值文字，过重锐化，背景细节压过主体，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-simple-cartoon-character',
    label: '3D人物（简约卡通风）',
    category: '3D动漫',
    thumb: '/comic-styles/3d-simple-cartoon-character.webp',
    prompt: '简约三维卡通视觉，圆润几何形体、精简五官与稳定比例，柔和低饱和配色；宽大柔光、轻微接触阴影与哑光材质，衣物和物件保留必要轮廓及色块，构图干净、主体清晰',
    negative: '复杂毛发，写实皮肤纹理，多余装饰，把角色全部幼儿化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-cartoon-animation',
    label: '3D卡通动画风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-cartoon-animation.webp',
    prompt: '三维卡通动画镜头质感，连贯统一的造型、自然表情和有弹性的姿态；明快协调色彩，柔和体积光和层次阴影，简化但可信的材质，镜头构图强调动作方向、人物关系与空间连续性',
    negative: '模型僵硬，夸张动作破坏原意，写实卡通风格混用，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-game-concept-art',
    label: '美国游戏概念艺术风格',
    category: '2D插画',
    thumb: '/comic-styles/american-game-concept-art.webp',
    prompt: '二维游戏概念绘画，扎实形体、强烈剪影与有重点的厚涂细节，沉稳底色和局部高饱和强调色；戏剧性绘画光影、材质块面与空气透视表现空间，构图突出力量感和叙事重心',
    negative: '照片质感，三维渲染感，照片拼贴接缝，游戏界面，擅自增加武器或盔甲，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-y2k-fantasy',
    label: '复古Y2K奇幻风格',
    category: '2D插画',
    thumb: '/comic-styles/retro-y2k-fantasy.webp',
    prompt: '二维复古数字幻想插画，流畅轮廓、轻盈几何形状与细腻渐变，冰蓝、银紫与糖果粉协调搭配；珍珠高光、透明层次和少量闪耀点表现材质，构图具有漂浮感与空间节奏',
    negative: '照片质感，三维渲染感，文字贴纸，满屏闪光，无依据的角色装饰或梦幻道具，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'japanese-flat-illustration',
    label: '日系平涂插画风格',
    category: '2D插画',
    thumb: '/comic-styles/japanese-flat-illustration.webp',
    prompt: '二维日系平涂插画，细致干净线条、清楚色块和少量分级阴影，清淡协调的低饱和配色；服装及道具通过轮廓与局部纹理表现，光影简洁、留白舒适，构图注重人物姿态和日常情绪',
    negative: '照片质感，三维渲染感，三维体积渲染，厚重渐变，杂乱装饰，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'vaporwave-illustration',
    label: '插画蒸汽波风格',
    category: '2D插画',
    thumb: '/comic-styles/vaporwave-illustration.webp',
    prompt: '二维蒸汽波数字插画，粉紫、青蓝与柔和橙色渐变，简洁几何轮廓与复古数码肌理；柔亮边缘、有限高光和层叠平面形成梦幻空间，构图空旷且有图形节奏',
    negative: '照片质感，三维渲染感，过量噪点，额外文字，无依据的雕像或霓虹网格，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-fantasy-rpg',
    label: '3D魔幻角色扮演游戏',
    category: '3D动漫',
    thumb: '/comic-styles/3d-fantasy-rpg.webp',
    prompt: '三维幻想游戏过场质感，清晰角色剪影和精细但有层级的形体，沉稳宝石色与土石色搭配；戏剧性主光、柔和轮廓光和空气透视，皮革、织物、金属与石材真实，构图突出人物和环境尺度',
    negative: '游戏界面，装备堆叠，擅自增加魔法，怪物或种族设定，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'cyberpunk-digital-illustration',
    label: '赛博朋克数字插画风格',
    category: '2D插画',
    thumb: '/comic-styles/cyberpunk-digital-illustration.webp',
    prompt: '二维科幻数字绘画，锐利线条、清晰明暗块面与层叠空间，深蓝青底色搭配局部品红霓虹；发光与反射以绘画方式表现，金属玻璃纹理有节制，透视构图强调纵深和紧张感',
    negative: '照片质感，三维渲染感，真人照片感，满屏荧光，杂乱标牌文字，额外机械改造，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'game-concept-art',
    label: '游戏概念艺术风格',
    category: '2D插画',
    thumb: '/comic-styles/game-concept-art.webp',
    prompt: '二维概念设计绘画，明确剪影、合理结构与重点精绘区域，限制主色数量并以局部亮色引导视线；清楚绘画光向、材质区分和空气透视，构图突出场景空间或对象结构，细节密度有主次',
    negative: '照片质感，三维渲染感，照片拼贴，游戏界面，草稿标注，无关装备，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-anime',
    label: '国漫二次元常用风格',
    category: '2D插画',
    thumb: '/comic-styles/chinese-anime.webp',
    prompt: '二维国漫画面，流畅细线、清晰平涂与细腻局部渐变，协调青绿暖金和自然肤色；赛璐璐阴影与适量边缘光，服装、发丝和环境采用统一绘画语言，人物比例与表情克制，构图含蓄有层次',
    negative: '照片质感，三维渲染感，三维塑料感，过量发光，擅自改成古装仙侠，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'clay-animation',
    label: '粘土动画风格',
    category: '3D动漫',
    thumb: '/comic-styles/clay-animation.webp',
    prompt: '三维手工粘土动画质感，柔软圆润形体、细微指压痕和手工边缘，温润低饱和色彩；柔和棚光、真实接触阴影和哑光粘土表面，场景与道具保持一致手作尺度，构图清晰有趣',
    negative: '光滑塑料，照片肤质，过度粗糙纹理，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'enhanced-3d-cartoon-render',
    label: '3D加强版卡通渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/enhanced-3d-cartoon-render.webp',
    prompt: '细节丰富的三维卡通画面，保留鲜明轮廓和概括比例，加强表情、发丝及重点材质细节；鲜活但协调的配色，柔和全局光、层次轮廓光和可信接触阴影，构图明确、体积扎实',
    negative: '把卡通推成真人写实，复杂纹理抢眼，高光过亮，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-3d-fantasy-animation',
    label: '3D中国奇幻动画',
    category: '3D动漫',
    thumb: '/comic-styles/chinese-3d-fantasy-animation.webp',
    prompt: '东方幻想三维动画画面，流畅形体、精致面部与富于韵律的造型，青黛、暖金和绛红协调；柔和主光、适量体积光与空气透视，织物、木石和饰品材质细腻，构图宏阔而有留白',
    negative: '特效淹没主体，擅自增加法术，神兽或奇幻身份，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-glossy-latex',
    label: '3D光泽乳胶渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-glossy-latex.webp',
    prompt: '三维光泽乳胶材质语言，圆润连续曲面与干净轮廓，统一柔和色彩；宽幅柔光形成平滑高光带、柔和环境反射和清晰接触阴影，构图简洁突出形体，光泽仅表现表面质感',
    negative: '过曝镜面，黏腻细节，擅自改变衣物款式或覆盖人物面部特征，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: '3d-jelly-plastic',
    label: '3D果冻状塑料风格',
    category: '3D动漫',
    thumb: '/comic-styles/3d-jelly-plastic.webp',
    prompt: '三维半透明软塑料视觉，饱满圆润形体、果冻般透光与柔和折射，清透糖果色相互协调；背光与宽大柔光突出边缘厚度，阴影轻盈而真实，构图干净、轮廓可辨',
    negative: '所有对象完全透明，强烈色散，人物五官被折射扭曲，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'surreal-melting-dream',
    label: '达利风格',
    category: '2D插画',
    thumb: '/comic-styles/surreal-melting-dream.webp',
    prompt: '二维超现实主义绘画，精细写实笔法结合梦境般空间，赭黄、沙褐与深蓝形成对照；清晰定向光、细腻渐变和修长阴影，材质细节丰富，空旷构图呈现静谧陌生感，软化或融化仅用于剧本允许的对象',
    negative: '照片质感，三维渲染感，复刻具体作品，额外象征物，改变人物形体，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'stop-motion-animation',
    label: '定格动画风格',
    category: '3D动漫',
    thumb: '/comic-styles/stop-motion-animation.webp',
    prompt: '实体模型定格动画质感，手工制作的形体、轻微不规则边缘与统一尺度，克制温暖配色；真实棚光、柔和接触阴影，布料、木纸、树脂等材质按对象区分，构图稳定、空间像可触摸的布景',
    negative: '真人照片，真人演员，照片级真实皮肤，过分光滑数码表面，刻意模糊，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'black-white-ink',
    label: '黑白水墨风格',
    category: '2D插画',
    thumb: '/comic-styles/black-white-ink.webp',
    prompt: '二维黑白水墨画面，以浓淡墨色、纸白和干湿笔触表现形体；墨色晕染与飞白纹理自然，明暗依靠墨层和留白，近实远虚形成空间，构图简练、主体笔势清楚，气氛沉静有力量',
    negative: '照片质感，三维渲染感，彩色混入，照片阴影，墨团遮住五官或动作，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'western-3d-cartoon',
    label: '3D西方卡通风格',
    category: '3D动漫',
    thumb: '/comic-styles/western-3d-cartoon.webp',
    prompt: '西方卡通三维视觉，圆润大块面、醒目轮廓和有节制的夸张比例，明快色块与自然肤色；柔和主光、干净阴影和简化材质，构图注重姿态、表情与空间可读性，整体轻快亲切',
    negative: '复杂写实纹理，僵硬模型表情，无关儿童玩具元素，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'high-definition-3d-realism',
    label: '高清3D真实渲染风格',
    category: '3D动漫',
    thumb: '/comic-styles/high-definition-3d-realism.webp',
    prompt: '高精度写实三维视觉，真实比例、准确结构与自然色彩；光源、反射、折射和接触阴影可信，皮肤、发丝、织物及环境表面细节清晰而不过锐，景深与构图突出主体及材质层次',
    negative: '真人实拍照片感，蜡像皮肤，纹理噪点，镜面泛滥，过度虚化，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-comic-animation',
    label: '美国漫画动画插画风格',
    category: '2D插画',
    thumb: '/comic-styles/american-comic-animation.webp',
    prompt: '二维美式漫画动画画面，富有力度的轮廓线、鲜明平涂色块与适量网点纹理，饱满而协调的对比色；图形化高光和大块阴影塑造形体，对角线与透视构图强调动作和情绪',
    negative: '照片质感，三维渲染感，真人照片感，三维塑料光泽，对白框，无关拟声文字，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-textured-psychedelic',
    label: '复古肌理迷幻插画风格',
    category: '2D插画',
    thumb: '/comic-styles/retro-textured-psychedelic.webp',
    prompt: '二维复古迷幻绘画，流动曲线、平面色块与纸张印刷颗粒，赭橙、紫红和青绿形成有节奏的配色；以图形层叠和色彩对比塑造空间，轮廓清晰、纹理有节制，构图富于装饰节奏',
    negative: '照片质感，三维渲染感，噪点遮住主体，额外幻觉物件，人物五官扭曲，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'childrens-crayon',
    label: '儿童蜡笔手绘插画风格',
    category: '2D插画',
    thumb: '/comic-styles/childrens-crayon.webp',
    prompt: '二维蜡笔手绘画面，质朴不规则线条、简洁形体和鲜活但协调的色彩；纸张纹理、蜡笔颗粒与叠色擦痕自然可见，阴影简化为色块，构图直观温暖、人物身份清晰',
    negative: '照片质感，三维渲染感，数码光滑渐变，因画风擅自把成年角色改成儿童，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'black-white-2d-comic-animation',
    label: '黑白二维漫画动画风格',
    category: '2D插画',
    thumb: '/comic-styles/black-white-2d-comic-animation.webp',
    prompt: '二维黑白漫画动画视觉，清晰墨线、纯黑块面与精细网点灰阶；线条粗细区分前后景，以分级阴影和排线呈现材质，构图强调人物剪影、动作方向和情绪，面部与空间细节可辨',
    negative: '照片质感，三维渲染感，彩色残留，水墨晕染，照片灰阶，额外分格或对白框，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'high-quality-2d-action-anime',
    label: '高质量2D热血漫风格',
    category: '2D插画',
    thumb: '/comic-styles/high-quality-2d-action-anime.webp',
    prompt: '二维高精度动画画面，利落线稿、扎实人体结构与富有张力的姿态，鲜明但受控的冷暖配色；赛璐璐分级阴影、清楚高光与精绘环境，透视构图强调动作方向和视觉重心',
    negative: '照片质感，三维渲染感，三维质感，特效淹没角色，擅自增加战斗或改变表情意图，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'eighties-cyberpunk-manga',
    label: '大友克洋风格',
    category: '2D插画',
    thumb: '/comic-styles/eighties-cyberpunk-manga.webp',
    prompt: '二维复古科幻漫画视觉，精密细线、写实人体比例和密集但有主次的环境结构；低饱和灰绿、钢蓝与局部红色，硬朗阴影、排线及手绘机械材质，透视准确、构图具有压迫感',
    negative: '照片质感，三维渲染感，复刻具体人物或作品，现代霓虹泛滥，额外机械改造，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'dark-thick-paint-illustration',
    label: '暗色调厚涂风格插画',
    category: '2D插画',
    thumb: '/comic-styles/dark-thick-paint-illustration.webp',
    prompt: '二维暗色厚涂绘画，沉稳深褐、暗蓝与低饱和暖色，丰富笔触与明确体块；局部主光和厚重但有层次的阴影，材质通过色面、笔触与边缘虚实表现，构图聚焦人物和情绪',
    negative: '照片质感，三维渲染感，纯黑遮蔽主体，数码塑料感，杂乱细节，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'midcentury-japanese-cartoon',
    label: '手冢治虫时代卡通画风',
    category: '2D插画',
    thumb: '/comic-styles/midcentury-japanese-cartoon.webp',
    prompt: '二维经典早期日式卡通视觉，圆润简洁造型、弹性墨线与富于表现力的五官；清爽有限配色、平涂和少量阴影，材质概括为图形，构图清晰、表情易读，保留角色辨识度',
    negative: '照片质感，三维渲染感，现代高光特效，复杂写实纹理，复刻具体角色，擅自幼化人物，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'shanghai-animation-film',
    label: '上美画风',
    category: '2D插画',
    thumb: '/comic-styles/shanghai-animation-film.webp',
    prompt: '二维中国经典美术动画视觉，流畅手绘线条、民族装饰韵律与简洁造型；朱红、青绿、赭黄等传统色协调搭配，以平涂、淡染和纸上笔触表现材质，留白与层叠构图富于节奏，气质质朴雅致',
    negative: '照片质感，三维渲染感，三维光泽，额外传统饰物，复刻具体动画角色，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-mythology',
    label: '中国神话风格',
    category: '2D插画',
    thumb: '/comic-styles/chinese-mythology.webp',
    prompt: '二维东方神话绘画，流畅有力的轮廓、细腻服饰线条和层叠空间；青绿、绛红与古金形成庄重配色，绘画式明暗、云雾般淡染与织物木石纹理，构图宏阔而含蓄',
    negative: '照片质感，三维渲染感，无关神兽，法器，神光堆叠，不擅自增加神祇身份或改变剧本世界规则，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'two-dimensional-cartoon',
    label: '二维卡通插画风格',
    category: '2D插画',
    thumb: '/comic-styles/two-dimensional-cartoon.webp',
    prompt: '二维卡通插画，圆润概括形体、清楚轮廓与一致线条，明快协调的有限配色；平涂色块与简洁分级阴影，材质以必要纹理和形状区分，构图易读、表情自然、空间关系清楚',
    negative: '照片质感，三维渲染感，写实照片，三维体积高光，不必要的复杂背景，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'dark-concept-art',
    label: '黑暗原画概念风格',
    category: '2D插画',
    thumb: '/comic-styles/dark-concept-art.webp',
    prompt: '二维暗色概念绘画，沉稳冷灰、深蓝与少量暖色，明确剪影和重点精绘；戏剧性局部光、厚重材质与空气透视构建空间，构图强调大形体和人物环境尺度，暗部仍保留层次',
    negative: '照片质感，三维渲染感，全黑画面，照片拼贴，设计标注，擅自增加怪物，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'chinese-shadow-puppet',
    label: '皮影戏插画风格',
    category: '2D插画',
    thumb: '/comic-styles/chinese-shadow-puppet.webp',
    prompt: '二维皮影艺术视觉，侧面感与平面剪影语言、细致镂空线纹和半透明皮革纸质肌理；赭黄、朱红、墨黑与暖白协调，柔和背光透出层叠色彩，横向层次构图、轮廓清楚',
    negative: '照片质感，三维渲染感，三维照片阴影，过细纹样遮住人物，擅自改变动作或视线方向，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'american-dark-illustration',
    label: '美式黑暗插画风格',
    category: '2D插画',
    thumb: '/comic-styles/american-dark-illustration.webp',
    prompt: '二维美式暗色插画，粗细鲜明的墨线、硬朗形体与有节制的厚涂，暗褐、深红和冷灰搭配；强烈局部光与大块阴影，皮革、织物和粗糙表面用笔触刻画，构图紧凑、情绪压迫',
    negative: '照片质感，三维渲染感，全黑失去细节，无关恐怖符号，额外血腥内容，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'dark-manga',
    label: '暗黑漫画风格',
    category: '2D插画',
    thumb: '/comic-styles/dark-manga.webp',
    prompt: '二维暗黑漫画视觉，锋利墨线、密集排线与高反差黑白灰，有限暗色辅助；硬朗明暗分割和精细线纹表现皮肤衣料，紧凑框景、遮挡和倾斜透视营造不安，人物轮廓清楚',
    negative: '照片质感，三维渲染感，额外对白框，过密线条遮住五官，无依据的血腥或畸变，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'minimal-illustration',
    label: '简洁插画风格',
    category: '2D插画',
    thumb: '/comic-styles/minimal-illustration.webp',
    prompt: '二维极简插画，精简线条、几何概括形体和少量必要细节，低饱和有限配色；平涂与轻微色块阴影区分层次，材质只保留识别特征，留白充足、构图均衡、主体直观',
    negative: '照片质感，三维渲染感，复杂纹理，三维光泽，过度抽象损害人物或道具辨识度，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'retro-halftone-dark-gothic',
    label: '复古半色调暗色调哥特风格',
    category: '2D插画',
    thumb: '/comic-styles/retro-halftone-dark-gothic.webp',
    prompt: '二维复古哥特印刷插画，精细墨线、版画排线与半色调网点，墨黑、暗红和旧纸米色协调；强烈块面明暗、纸张颗粒和有限套色肌理，纵向构图与装饰性线条形成庄重压迫感',
    negative: '照片质感，三维渲染感，噪点过密，额外文字边框，擅自增加宗教或恐怖物件，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'oriental-ink-wash',
    label: '东方水墨画风',
    category: '2D插画',
    thumb: '/comic-styles/oriental-ink-wash.webp',
    prompt: '二维东方水墨绘画，水墨浓淡结合少量青绿与赭色，流畅笔势、淡染和自然纸纹；光影依靠墨层虚实和大面积留白，近景用笔清晰、远景渐淡，构图舒展且有诗意，人物与物件形态可辨',
    negative: '照片质感，三维渲染感，照片渲染，艳丽重彩，过度晕染遮蔽主体，低质量，模糊，水印，标志，文字，字幕',
  },
  {
    key: 'pixel-art',
    label: '像素风',
    category: '2D插画',
    thumb: '/comic-styles/pixel-art.webp',
    prompt: '二维像素美术，统一像素网格、清晰阶梯边缘和有限调色板；以有层次的色块、局部抖动纹理和离散明暗表现材质与光线，轮廓简洁、构图易读，人物、场景和道具保持一致像素密度',
    negative: '照片质感，三维渲染感，抗锯齿模糊，平滑渐变，照片纹理，额外游戏界面，低质量，模糊，水印，标志，文字，字幕',
  },
]

export const DEFAULT_STYLE_KEY = 'cinematic-realism'

/** 旧项目的 style_key 兼容映射：老的四套风格对应到新风格库 */
const LEGACY_STYLE_MAP: Record<string, string> = {
  cinematic: 'cinematic-realism',
  guoman: 'hong-kong-cinema',
  anime: 'modern-cel-anime',
  ink: 'oriental-ink-fantasy',
}

/** 按 key 取风格，自动兼容旧 key；取不到返回 undefined */
export function styleByKey(key: string | undefined | null): ComicStyle | undefined {
  if (!key) return undefined
  return (
    STYLE_PRESETS.find((s) => s.key === key) ||
    STYLE_PRESETS.find((s) => s.key === LEGACY_STYLE_MAP[key])
  )
}

/** 制作风格（= 后端 PROJECT_STYLES 的 3d / realistic）由画面风格预设推导。
 *  以前「制作风格」和「画面风格」是两个各选各的下拉，能选出「3D 动漫 + 电影级写实」这种
 *  自相矛盾的组合：正向词写真人电影剧照，负向词又禁三维渲染感，模型只能顾一头。
 *  现在只留画面风格一个入口：真人电影级 → 仿真人，其余（日式动漫 / 3D 动漫 / 实验室）→ 3D 动漫。 */
export function prodStyleForStyleKey(key: string | undefined | null): '3d' | 'realistic' {
  return styleByKey(key)?.category === '真人电影级' ? 'realistic' : '3d'
}

/* ------------------------------------------------------------------ 打磨12：项目「实际生效」的风格词
 * 和后端 services/style_presets.py 的 effective_style / effective_style_negative / style_effective_info 同一口径
 * （backend/tests/test_p12_style.py 会核对下面两张表和 DEFAULT_STYLE_TEXT 与后端一致）。
 * 设置弹窗要显示「出图时真正用的词」：老项目存的可能是预设旧版本，后端会自动换成预设最新版。 */

/** 没选预设、也不是真人写实项目时，后端用的默认风格（= 后端 DEFAULT_STYLE） */
export const DEFAULT_STYLE_TEXT = '国漫风格，电影感构图，干净线条，鲜明色彩，高质量'

/** 预设改过的旧原文（= 后端 PRESET_PROMPT_HISTORY / PRESET_NEGATIVE_HISTORY）。以后改预设词，两边一起追加 */
const PRESET_PROMPT_HISTORY: Record<string, string[]> = {}
const PRESET_NEGATIVE_HISTORY: Record<string, string[]> = {
  'stop-motion-animation': ['过分光滑数码表面，无关玩偶化，刻意模糊，低质量，模糊，水印，标志，文字，字幕'],
  '3d-cartoon-miniature': ['真实航拍感，强烈虚化，把人物变成无关玩偶，低质量，模糊，水印，标志，文字，字幕'],
  'ue5-realistic-render': ['过锐贴图，假亮高光，游戏界面，僵硬蜡像肤质，低质量，模糊，水印，标志，文字，字幕'],
  '3d-pbr-realism': ['所有表面一样发亮，过锐纹理，悬浮阴影，低质量，模糊，水印，标志，文字，字幕'],
  'high-definition-3d-realism': ['蜡像皮肤，纹理噪点，镜面泛滥，过度虚化，低质量，模糊，水印，标志，文字，字幕'],
}

/** preset 跟随预设 · upgraded 存的是预设旧版本、出图自动用最新版 · custom 改过 · default 默认国漫 · none 没设置 */
export type StyleSource = 'preset' | 'upgraded' | 'custom' | 'default' | 'none'

export type EffectiveStyle = {
  preset?: ComicStyle
  prompt: string
  negative: string
  promptSource: StyleSource
  negativeSource: StyleSource
}

const normText = (s: unknown) => String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ')
const SOURCES: StyleSource[] = ['preset', 'upgraded', 'custom', 'default', 'none']

function historyPreset(cfg: Record<string, unknown>): ComicStyle | undefined {
  const byKey = styleByKey(String(cfg.style_key || ''))
  if (byKey) return byKey
  const prompt = normText(cfg.style_prompt)
  if (!prompt) return undefined
  return (
    STYLE_PRESETS.find((s) => normText(s.prompt) === prompt) ||
    STYLE_PRESETS.find((s) => (PRESET_PROMPT_HISTORY[s.key] || []).some((o) => normText(o) === prompt))
  )
}

/** 存的词是某预设的旧版本 → 返回该预设当前的词；否则空串（= 后端 upgrade_stored_style） */
function upgradeStored(cfg: Record<string, unknown>, field: 'prompt' | 'negative'): string {
  const stored = normText(field === 'prompt' ? cfg.style_prompt : cfg.style_negative)
  if (!stored) return ''
  const preset = historyPreset(cfg)
  if (!preset) return ''
  const current = field === 'prompt' ? preset.prompt : preset.negative
  const olds = (field === 'prompt' ? PRESET_PROMPT_HISTORY : PRESET_NEGATIVE_HISTORY)[preset.key] || []
  return stored !== normText(current) && olds.some((o) => normText(o) === stored) ? current : ''
}

/** 项目当前出图 / 写稿真正用的风格正向词、负向词和来源。
 *  接口带了 style_effective（后端算好的）就用接口的；没带（老后端 / 字段缺失）就按同一套规则本地算。 */
export function effectiveStyleInfo(
  config: Record<string, unknown> | null | undefined,
  prodStyle?: string | null,
  server?: unknown,
): EffectiveStyle {
  const cfg = config || {}
  const preset =
    styleByKey(String(cfg.style_key || '')) ||
    ((prodStyle || cfg.prod_style) === 'realistic' ? styleByKey(DEFAULT_STYLE_KEY) : undefined) ||
    historyPreset(cfg) // 没存 key、但正文就是某个预设（或其旧版）
  if (server && typeof server === 'object') {
    const s = server as Record<string, unknown>
    const ps = SOURCES.find((x) => x === s.prompt_source)
    const ns = SOURCES.find((x) => x === s.negative_source)
    if (typeof s.prompt === 'string' && typeof s.negative === 'string' && ps && ns) {
      return { preset: styleByKey(String(s.preset_key || '')) || preset, prompt: s.prompt, negative: s.negative, promptSource: ps, negativeSource: ns }
    }
  }
  const storedPrompt = String(cfg.style_prompt ?? '').trim()
  const storedNegative = String(cfg.style_negative ?? '').trim()
  const upPrompt = upgradeStored(cfg, 'prompt')
  const upNegative = upgradeStored(cfg, 'negative')

  let prompt: string
  let promptSource: StyleSource
  if (storedPrompt) {
    prompt = upPrompt || storedPrompt
    promptSource = upPrompt ? 'upgraded' : preset && normText(storedPrompt) === normText(preset.prompt) ? 'preset' : 'custom'
  } else if (preset) {
    prompt = preset.prompt
    promptSource = 'preset'
  } else {
    prompt = DEFAULT_STYLE_TEXT
    promptSource = 'default'
  }

  let negative = ''
  let negativeSource: StyleSource = 'none'
  if (storedNegative) {
    negative = upNegative || storedNegative
    negativeSource = upNegative ? 'upgraded' : preset && normText(storedNegative) === normText(preset.negative) ? 'preset' : 'custom'
  } else if (storedPrompt) {
    // 自定义了正向词又没存负向词：只有正向词就是该预设原文（或旧版）时才配预设负向词
    const keyed = styleByKey(String(cfg.style_key || ''))
    if (keyed && (keyed.prompt === storedPrompt || keyed.prompt === upPrompt)) {
      negative = keyed.negative
      negativeSource = 'preset'
    }
  } else if (preset) {
    negative = preset.negative
    negativeSource = 'preset'
  }
  return { preset, prompt, negative, promptSource, negativeSource }
}

export const RESOLUTIONS = ['480p', '720p', '1080p'] as const

/** 项目题材（= 后端 models/project.py 的 PROJECT_TYPES / PROJECT_TYPE_LABELS）。
 *  提示词模板按「题材 + 制作风格 + 分镜档位」选，所以新建向导和项目设置必须共用这一份。 */
export const PROJECT_TYPE_OPTIONS = [
  { key: 'lishi_gudai', label: '历史古代剧' },
  { key: 'chuantong_xuanhuan', label: '传统玄幻剧' },
  { key: 'shenmo_xiuxian', label: '神魔修仙剧' },
  { key: 'dushi_yanqing', label: '都市言情剧' },
  { key: 'nongcun_xiangtu', label: '农村乡土剧' },
  { key: 'guzhuang_chuanyue', label: '古装穿越剧' },
  { key: 'kehuan_feitu', label: '科幻废土剧' },
] as const

/** 分镜档位（秒）= 后端 PROMPT_DURATIONS。 */
export const SHOT_TIERS = [10, 15] as const
