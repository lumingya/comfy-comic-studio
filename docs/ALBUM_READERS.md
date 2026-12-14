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

## 选择给使用者的选项

在模板工作室的设计栏展开「导出选项」，勾选要给使用者的功能，另存为自己的模板。也可在 JSON 顶层写入 `"controls": ["captions", "signature"]`。这让用户选择是否显示旁白和填写署名，主题色和边框由设计固定，阅读页不显示生成提示词。

| 控制项 | 模板中的用法 | 未开放时 |
|---|---|---|
| `captions` | `{{caption}}` | 空字符串，已画在图片上的字保留 |
| `prompts` | `{{prompt}}` | 空字符串 |
| `signature` | `{{signature}}` | 空字符串 |
| `theme_color` | `{{themeColor}}` | 模板的 `options.accent` |
| `border` | `{{frameBorder}}` | 用户附加边框为 0，保留模板自身样式 |

省略 `controls` 或设为 `null` 沿用通用面板，空数组关闭表中全部选项。声明选项时也要在页面或脚本中使用相应值。固定出版页只在支持放大时提供单图文字选项。格式、图片质量和是否附带可回导资料由交付者选择。勾选附带资料会额外写入完整台词与正向提示词，独立于可见文字的设置。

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

## 永夜列车的设计取舍

[模板声明](../server/mio_server/album/builtin/export-midnight.json)和[阅读器资源](../server/mio_server/album/readers/midnight/)各自独立。作者固定一幅一站，在路线图中按话分组。读者可以跳站、听车轮声、切换日光、点窗看全图、点旁白阅读日记。滚轮、滑动、左右键翻页，Home 和 End 跳到首尾，Esc 关闭面板或退出纯图。无需专用分镜或再次出图。

站台由 Canvas 绘制。车窗通过 WebGL 采样每幅图的低分辨率色彩，生成雨滴、远山与灯火，完整主图单独等比显示。无 WebGL 或偏好低动效时使用静态背景。作者可在模板的 `assets.foreground` 放置带透明通道的前景图，随指针产生视差。纯图模式隐藏装饰。音效在读者开启后本地合成。

车票只记录本次打开期间实际到访的站点，重读可补章，刷新后重新计数。票面最多展示当前站附近六站，统计涵盖全部到访站。独立网页可保存 PNG，工作室内嵌试读只展示车票。
