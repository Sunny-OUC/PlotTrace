# PlotTrace

在 VS Code 中从图片跳到保存它的 Python 脚本，也可以通过图谱浏览整个项目的脚本与产物。离线分析，不运行科研脚本，不修改项目文件。

![PlotTrace 深色图谱：左侧的 Python 脚本通过连线关联右侧的图表缩略图](assets/preview.png)

*图谱界面截图（模拟数据）。点击 `signal.png` 与 `signals.py` 之间的连线，即可跳到保存这张图的代码行。*

## 安装与使用

1. 下载 VSIX 安装包，在 VS Code 的扩展面板选择「… → 从 VSIX 安装」。
2. 打开受信任的本地项目文件夹，点击左侧 PlotTrace 图标。
3. 点击图片打开原图，点击脚本或连线跳转到保存位置。已打开图片时也可以点击右上角或状态栏的「溯源」。

## 图谱

- 按修改时间排序，支持目录、文件类型和关键词筛选。缩略图按页加载，首尾可循环翻页。
- 点击图谱空白处后，按 `空格` 或 `→` 翻到下一页，`Shift+空格` 或 `←` 回到上一页。`Tab` 切换焦点，聚焦图谱节点时按空格打开它。
- 支持 PNG、JPEG、WebP、SVG、PDF 和 CSV。PNG、JPEG、WebP 按需生成缩略图，超过 32 MiB 或 6400 万像素的原图不生成缩略图，仍可打开原图。
- 识别 `savefig`、`to_csv`、`write_image`、`imwrite`、写模式 `open` 及常见路径拼接和函数传参。动态路径可能只有候选或无法匹配。连线不是运行历史证明。
- 扫描后可在侧栏查看未匹配产物。索引和缩略图保存在 VS Code 的扩展存储目录；命令 **PlotTrace: 清理当前工作区缓存** 可清理当前项目的缓存。

## 需要安装 Python 吗？

**使用插件不需要。** PlotTrace 自带 Python 语法解析器，使用 VS Code 内置的 JavaScript 环境扫描 UTF-8 源码，并用 Webview 生成缩略图。无需安装 Python、Node.js、Pillow 或项目依赖，也不需要联网。

插件只分析已有代码和文件，不会替你运行脚本或生成原图。自行运行绘图脚本仍需项目本身要求的环境。

## 从源码打包

仅开发者从源码打包时需要 Python：在项目根目录运行 `python build.py` 即可生成 VSIX，只用标准库。安装包可附到 GitHub Releases，不要提交到源码仓库。

## 许可

[MIT](LICENSE)。随包提供的 Lezer 解析器及其依赖见[第三方许可](vendor/NOTICE.txt)。
