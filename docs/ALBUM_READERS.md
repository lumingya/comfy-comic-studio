# 设计离线 HTML 画册

创作者把同一组成图套进不同模板。模板作者决定构图、交互和可调项。绘页负责提供成图、通用能力和离线文件。更换模板不用改分镜、重新生成图片或修改已保存的画布。

## 先选呈现方式

| 作者要设计的内容 | 适合的入口 |
|---|---|
| 用 HTML 和 CSS 排版，沿用通用阅读器 | 模板工作室另存一份模板，调整样式和导出选项 |
| 精确摆放图框，HTML、PDF 和图包使用相同分页 | [分页模板](ALBUM_EDITIONS.md)的 `edition.pages` 与 `edition.actions` |
| 自定义镜头、空间、音频、手势或阅读路线 | 在已启用的代码扩展中注册 `album_reader`，由 HTML 模板选择 |
| 改变整个输出格式或文件组织 | 注册[导出器](../server/mio_server/extensions/README.md) |

一套固定分页模板通过 `edition.actions` 分别开放 `reorder`、`zoom` 和 `browse`。例如「蓝时」允许用户把两幅图互换位置，「海盐札记」固定顺序。展示顺序只随该话、该模板保存。HTML 场景还可以由阅读器自己定义拖动、镜头、图层等操作。读者手中的离线文件不回写工作区。

## 阅读器会收到哪些图片

普通 HTML 模板和自定义 `album_reader` 接收按阅读顺序排列的图片。没有排版时，每张采用图是一幅。已保存格框、裁切或文字层时，默认沿画布全宽分段，保留留白与跨格文字。每段在缩放前最高 1600 像素。一则四幕故事交给阅读器时，可能只有两幅长图，也可能多于四幅。

目录、翻页和场景入口都应按实际收到的图片计数。设计模板时，试一幅长图和一组横竖混排的原图。需要逐幕安排图框时，使用[分页模板](ALBUM_EDITIONS.md)。通过 API 显式传入 `lettered: false` 可以跳过画布排版，直接使用采用图。

## 选择给使用者的选项

在模板工作室的设计栏展开「导出选项」，勾选要给使用者的功能，另存为自己的模板。也可在 JSON 顶层写入 `"controls": ["captions", "signature"]`。这让用户选择是否显示旁白和填写署名，主题色和边框由设计固定，阅读页不显示生成提示词。

| 控制项 | 模板中的用法 | 未开放时 |
|---|---|---|
| `captions` | `{{caption}}` | 空字符串，已画在图片上的字保留 |
| `prompts` | `{{prompt}}` | 空字符串 |
| `signature` | `{{signature}}` | 空字符串 |
| `theme_color` | `{{themeColor}}` | 模板的 `options.accent` |
| `border` | `{{frameBorder}}` | 用户附加边框为 0，保留模板自身样式 |
| `initial_view` | 通用 HTML 阅读器打开时的版式 | 跟随模板 |

省略 `controls` 或设为 `null` 时开放前五项，空数组关闭全部选项。声明选项时也要在页面或脚本中使用相应值。固定出版页只在支持放大时提供单图文字选项。格式、图片质量和是否附带可回导资料由交付者选择。勾选附带资料会额外写入完整台词与正向提示词，独立于可见文字的设置。

要允许指定开书版式，请像「留白」一样在 `controls` 里显式加入 `initial_view`。试读和导出请求都可传 `initial_view`，默认值 `template` 跟随模板，`single` 每次显示一幅，`double` 从每话第一幅起两两配对，奇数末幅独立显示。指定双页后手机也按双页打开，读者仍可切换。配对使用实际交给阅读器的图片，保留已排版画布的分段。固定分页和声明了 `reader` 的模板自行决定打开方式。

### 让题头、画面和旁白同屏

使用通用 HTML 阅读器时，可参照[留白](../server/mio_server/album/builtin/mio-fit.json)在每话的容器上声明 `data-mio-fit-viewport`。下面的结构让题头和首幅共用一屏，连续阅读时后续每幅各占一屏。单页、双页从题头开始显示，换话时也能看到新标题。

```html
{{#books}}
<article data-cc-book data-mio-fit-viewport style="--mio-frame-count:{{panelCount}}">
  <header><h1>{{title}}</h1></header>
  <main data-cc-pages>
    {{#frames}}
    <figure data-cc-frame>
      <img src="{{image}}" alt="{{name}}">
      <figcaption data-cc-caption>{{caption}}</figcaption>
    </figure>
    {{/frames}}
  </main>
</article>
{{/books}}
```

旁白紧跟图片，空旁白的标签内不留空白字符。阅读器按底栏的实际高度留出空间，横屏或底栏折行时也能看全画面。没有旁白或读者隐藏文字时，图片可用原来放置文字的空间，题头保持原位。较大的字号可使用更多行，过长的旁白可单独滚动。

## 给模板配自己的阅读器

以下代码放在一个[代码扩展](../server/mio_server/extensions/README.md)的入口模块。启用后，选「点击看旁白」导出 HTML 即可。按钮同时支持键盘，阅读时只显示作者设计的控制。此例在注册时直接提供模板，清单无需再重复列出同一份文件。

```python
from mio_server.album.readers import AlbumReader
from mio_server.album.templates import parse_template


def activate(mio):
    reader = AlbumReader(
        script="""
        for (const button of document.querySelectorAll('figure button')) {
          const note = button.nextElementSibling;
          if (!note.textContent.trim()) button.hidden = true;
          button.onclick = () => {
            note.hidden = !note.hidden;
            button.setAttribute('aria-expanded', String(!note.hidden));
          };
        }
        """,
        style="figure{margin:3vh auto;width:min(94%,60rem)}img{display:block;width:100%}",
    )
    mio.contribute("album_reader", "paper-note", reader, title="插画与旁白")
    tpl = parse_template({
        "id": "paper-album", "title": "点击看旁白",
        "controls": ["captions"], "reader": "paper-note",
        "html": """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <title>{{collectionTitle}}</title></head><body>
        {{#books}}<article data-cc-book><h1>{{title}}</h1>
        {{#frames}}<figure data-cc-frame><img src="{{image}}" alt="{{name}}">
        <button aria-expanded="false">旁白</button>
        <figcaption hidden data-cc-caption>{{caption}}</figcaption></figure>{{/frames}}
        </article>{{/books}}</body></html>""",
    })
    mio.contribute("album_template", tpl.id, tpl, title=tpl.title)
```

- 先读模板中的 DOM。脚本在正文结束后运行，后面还有 `mio-album-data`。要读取该数据块，请等到 `DOMContentLoaded`。优先直接使用各幕的图片和可见文字，保持源资料独立。
- 普通 JSON 只能选择已注册的阅读器，不能内嵌脚本或指定脚本路径。为空时沿用通用阅读器。专属阅读器自带整套脚本和样式，负责自己的按键、焦点、窄屏和低动效行为。`edition` 使用固定页阅读器，与 `reader` 互斥。
- 在扩展里可将 JS 与 CSS 分文件维护，注册时读为字符串。图片使用 `assets` 的图片 data URL 和 `{{asset:key}}`。样式、字体、代码与所需素材随文件打包。脚本和样式中不要包含对应的 HTML 结束标签。没有远程脚本、联网请求或外部框架依赖。
- 核心画册导出器按任务记录的注册来源和摘要选择阅读器。禁用相关扩展后，重新导出需要恢复该阅读器。已经导出的独立 HTML 仍可打开。替换全局画册导出器的扩展自行负责其输出逻辑。
- 给画面安排探索动效时，保留查看完整图像的方式。先试单张、横竖混排、长标题、无旁白及多话合集，再检查键盘、触屏、减弱动态效果与无 GPU 环境。

## 用一组成图设计五种阅读体验

下面五套模板共用这组阅读图片。模板作者固定阅读顺序和场景布局，向导出者开放旁白与署名。读者按左右键翻页，Home 和 End 跳到首尾，点「目录」按话选图，点「原图」看完整画面，点底栏展开全文和署名，Esc 关闭面板。选择、缩放、音乐和收藏进度只保留在当前页面内。

| 读者体验 | 作者决定的内容 | 输入与降级 |
|---|---|---|
| [无尽画境](../server/mio_server/album/readers/infinite/) · 点邮票进入画中，拖动或滚轮可逆向退回 | 在每幅图的 `data-portal` 写百分比坐标。例如 `79,26;20,70` 让奇数幅入口偏右上，偶数幅偏左下。读者能隐藏邮票、开启首尾循环 | 邮票直接缩印下一幅。未配置坐标时沿用四个默认位置。单图隐藏邮票和循环，减弱动态效果时直接换图 |
| [浮世剧场](../server/mio_server/album/readers/diorama/) · 拖动视角，选择落樱、夜萤或初雪 | 画面完整挂在卷轴上。山、枝条和粒子按不同速度移动。作者可以在 `assets.foreground` 加透明前景 | 无前景也有完整布景。无 Canvas 时保留卷轴与季节底色。可随时切换静止和流动 |
| [万象星馆](../server/mio_server/album/readers/constellation/) · 拖动旋转，放大后平移，点星靠近，Esc 返回星图 | 按话分组，每八幅续接一组。按「巡航」每六秒进入下一幅，打开目录或切到后台时暂停 | 星体由原图缩印，优先加载视野内的近星。星尘背景绘制不可用时仍能操作星图 |
| [记忆标本馆](../server/mio_server/album/readers/cabinet/) · 点「线索」找物件，台灯调光，信封读本幅，相机选图，日记读全篇 | 画框和物件位置与阁楼插画对应。每幅首次到访点亮窗星，最多显示四十颗，计数涵盖全部。竖屏另设大图 | 无旁白时信纸显示话名或画名。仅点击八音盒后合成短曲，不支持音频时隐藏该物件的按钮 |
| [镜界](../server/mio_server/album/readers/kaleidoscope/) · 切换液镜、棱镜、星尘，再点同一模式重播，移动指针拨动光线 | 读取原图与色板，光学效果短暂覆盖画面，静止后显示原图。横划换幅 | 缺少 WebGL 时保留三种布景和淡入。减弱动态效果时使用静态布景 |

### 在源码中复用阅读界面

这五套模板共用 [stage.js](../server/mio_server/album/readers/stage.js) 和 [stage.css](../server/mio_server/album/readers/stage.css)。对应的 [JSON 模板](../server/mio_server/album/builtin/) 提供空舞台 `#stage` 和可连续阅读的 `#originals`。成图和旁白留在后者，便于打印、回导和脚本不可用时阅读。配色变量由模板决定。背景插画和图层独立于作品图片，避免变成回导的分镜。

新增内置场景时，在 [SCENES](../server/mio_server/album/readers/__init__.py) 注册名字，在同名目录放置 `scene.js` 和 `scene.css`。样式中写成 `url("study.webp")` 的同目录 WebP 图片会随阅读器内嵌。扩展可直接注册自己的完整阅读器，不必采用这套结构。

- `createScene({stage, tools, frames, go, open, initial, reduced, signal, ...})` 接收挂载点、工具栏和各幅作品。通过 `go(index)` 选图，通过 `open(index)` 看原图。索引从零开始，使用 `setLoop(true)` 可让方向键和页脚同步循环。
- `contents()`、`journal()`、`photos()`、`note(title, text)` 分别打开目录、全文、相册和单页文字。使用图名、旁白和署名时写入文本节点。克隆图片时移除副本的 `data-mio-asset`。
- 返回 `show(index, previous, direction)`、`pause(paused)` 和 `destroy()`。首次显示时 `previous` 为 -1。用 `signal` 管理事件，面板打开或网页隐藏时暂停动效和声音，退出时释放定时器、观察器和绘图资源。

## 永夜列车的设计取舍

[模板声明](../server/mio_server/album/builtin/export-midnight.json)和[阅读器资源](../server/mio_server/album/readers/midnight/)各自独立。作者固定一幅一站，在路线图中按话分组。读者可以跳站、听车轮声、切换日光、点窗看全图、点旁白阅读日记。滚轮、滑动、左右键翻页，Home 和 End 跳到首尾，Esc 关闭面板或退出纯图。无需专用分镜或再次出图。

站台由 Canvas 绘制。车窗通过 WebGL 采样每幅图的低分辨率色彩，生成雨滴、远山与灯火，完整主图单独等比显示。无 WebGL 或偏好低动效时使用静态背景。作者可在模板的 `assets.foreground` 放置带透明通道的前景图，随指针产生视差。纯图模式隐藏装饰。音效在读者开启后本地合成。

车票只记录本次打开期间实际到访的站点，重读可补章，刷新后重新计数。票面最多展示当前站附近六站，统计涵盖全部到访站。独立网页可保存 PNG，工作室内嵌试读只展示车票。
