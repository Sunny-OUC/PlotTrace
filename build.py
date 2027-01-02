#!/usr/bin/env python3
"""PlotTrace VSIX packager (Python standard library only).

Usage:
    python build.py [--out PATH]

Reads extension metadata from package.json, then writes a VSIX (OPC zip)
containing [Content_Types].xml, extension.vsixmanifest and extension/<files>.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree
from xml.sax.saxutils import escape, quoteattr

ROOT = Path(__file__).resolve().parent
APP_NAME = "PlotTrace"
# Every workspace file that ships inside the VSIX, under extension/<name>.
PACKAGE_FILES = (
    "scanner.js",
    "cache.js",
    "uninstall.js",
    "reader.js",
    "vendor/python.cjs",
    "vendor/NOTICE.txt",
    "extension.js",
    "package.json",
    "plottrace.svg",
    "plottrace.png",
    "assets/preview.png",
    "index.html",
    "ui.js",
    "style.css",
    "preview.js",
    "preview.css",
    "README.md",
)

# OPC content type per suffix used inside the package.
CONTENT_TYPES = {
    ".json": "application/json",
    ".js": "application/javascript",
    ".vsixmanifest": "text/xml",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".cjs": "application/javascript",
    ".html": "text/html",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}

MANIFEST_NS = "http://schemas.microsoft.com/developer/vsx-schema/2011"


def load_metadata() -> dict:
    """Read VS Code extension metadata from package.json."""
    path = ROOT / "package.json"
    try:
        package = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"[build] 无法读取 {path}：{exc}") from exc
    if not isinstance(package, dict):
        raise SystemExit("[build] package.json 顶层必须是 JSON 对象")
    name = str(package.get("name") or "plottrace")
    publisher = str(package.get("publisher") or "local.plottrace")
    version = package.get("version")
    if not isinstance(version, str) or not version.strip():
        raise SystemExit("[build] package.json 缺少有效的 version 字段")
    display = str(package.get("displayName") or APP_NAME)
    description = str(
        package.get("description")
        or "PlotTrace: 离线查看 Python 脚本产物的图谱",
    )
    engines = package.get("engines") if isinstance(package.get("engines"), dict) else {}
    engine = str(engines.get("vscode") or "^1.75.0")
    kind = package.get("extensionKind")
    if isinstance(kind, list) and kind:
        kind = kind[0]
    if not isinstance(kind, str) or not kind:
        kind = "workspace"
    keywords = package.get("keywords")
    if not isinstance(keywords, list) or not keywords:
        keywords = ["plot", "graph", "trace", "offline", "python"]
    tags = ",".join(str(k) for k in keywords)
    return {
        "name": name,
        "publisher": publisher,
        "version": version,
        "display": display,
        "description": description,
        "engine": engine,
        "kind": kind,
        "tags": tags,
    }


def build_manifest(meta: dict) -> str:
    """Return extension.vsixmanifest XML for a VS Code extension."""
    attrs = " ".join([
        f"Id={quoteattr(str(meta['name']))}",
        f"Version={quoteattr(str(meta['version']))}",
        f"Publisher={quoteattr(str(meta['publisher']))}",
    ])
    tags = escape(meta["tags"])
    return "\n".join(
        [
            '<?xml version="1.0" encoding="utf-8"?>',
            f'<PackageManifest Version="2.0.0" xmlns="{MANIFEST_NS}" '
            'xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">',
            "  <Metadata>",
            f'    <Identity Language="en-US" {attrs} />',
            f"    <DisplayName>{escape(meta['display'])}</DisplayName>",
            f'    <Description xml:space="preserve">{escape(meta["description"])}</Description>',
            f"    <Tags>{tags}</Tags>",
            "    <Categories>Other</Categories>",
            "    <GalleryFlags>Public</GalleryFlags>",
            "    <Properties>",
            f'      <Property Id="Microsoft.VisualStudio.Code.Engine" Value={quoteattr(meta["engine"])} />',
            '      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />',
            '      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />',
            f'      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value={quoteattr(meta["kind"])} />',
            '      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />',
            '      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />',
            "    </Properties>",
            "    <Icon>extension/plottrace.png</Icon>",
            "    <License>extension/LICENSE.txt</License>",
            "  </Metadata>",
            "  <Installation>",
            '    <InstallationTarget Id="Microsoft.VisualStudio.Code" />',
            "  </Installation>",
            "  <Dependencies />",
            "  <Assets>",
            '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />',
            '    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />',
            '    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/plottrace.png" Addressable="true" />',
            '    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />',
            "  </Assets>",
            "</PackageManifest>",
            "",
        ]
    )


def build_content_types(suffixes: set[str]) -> str:
    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    ]
    for suffix in sorted(suffixes):
        content_type = CONTENT_TYPES.get(suffix)
        if content_type is None:
            raise SystemExit(f"[build] 未知文件类型 {suffix!r}，请在 CONTENT_TYPES 中登记")
        extension_name = suffix.lstrip(".")
        lines.append(
            f'  <Default Extension="{escape(extension_name)}" ContentType="{escape(content_type)}" />'
        )
    lines.append("</Types>")
    lines.append("")
    return "\n".join(lines)


def write_entry(zf: zipfile.ZipFile, arcname: str, data: bytes) -> None:
    """Write one deterministic, compressed ZIP entry."""
    info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = 0o100644 << 16
    zf.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def verify_vsix(path: Path, meta: dict, expected: set[str]) -> None:
    """Re-open the produced VSIX and check names, zip integrity and XML."""
    with zipfile.ZipFile(path) as zf:
        bad = zf.testzip()
        if bad is not None:
            raise SystemExit(f"[build] VSIX 校验失败：压缩条目损坏 {bad}")
        names = set(zf.namelist())
        if names != expected:
            raise SystemExit(
                f"[build] VSIX 校验失败：条目不符，缺少 {sorted(expected - names)}，多余 {sorted(names - expected)}"
            )
        manifest = ElementTree.fromstring(zf.read("extension.vsixmanifest"))
        identity = manifest.find(f".//{{{MANIFEST_NS}}}Identity")
        if identity is None:
            raise SystemExit("[build] VSIX 校验失败：清单缺少 Identity")
        want = {"Id": meta["name"], "Version": meta["version"], "Publisher": meta["publisher"]}
        for key, value in want.items():
            if identity.get(key) != value:
                raise SystemExit(
                    f"[build] VSIX 校验失败：Identity {key}={identity.get(key)!r}，期望 {value!r}"
                )
        for asset in manifest.findall(f".//{{{MANIFEST_NS}}}Asset"):
            if asset.get("Path") not in names:
                raise SystemExit(f"[build] VSIX 校验失败：清单引用的资源缺失 {asset.get('Path')}")
        children = [child.tag.rsplit("}", 1)[-1] for child in manifest]
        if children != ["Metadata", "Installation", "Dependencies", "Assets"]:
            raise SystemExit(f"[build] VSIX 校验失败：清单顶层顺序异常 {children}")
        metadata = manifest.find(f"{{{MANIFEST_NS}}}Metadata")
        if metadata is not None and metadata.find(f"{{{MANIFEST_NS}}}Assets") is not None:
            raise SystemExit("[build] VSIX 校验失败：Assets 不能位于 Metadata 内")
        categories = manifest.find(f".//{{{MANIFEST_NS}}}Categories")
        if categories is None or categories.text != "Other":
            raise SystemExit("[build] VSIX 校验失败：Categories 应为 Other")
        content_types = ElementTree.fromstring(zf.read("[Content_Types].xml"))
        typed = {item.get("Extension") for item in content_types.findall("{*}Default")}
        needed = {Path(name).suffix.lower().lstrip(".") for name in PACKAGE_FILES} | {"vsixmanifest", "txt"}
        if typed != needed:
            raise SystemExit(f"[build] VSIX 校验失败：内容类型后缀不符 {sorted(typed)}")
        if any(ext.startswith(".") for ext in typed):
            raise SystemExit("[build] VSIX 校验失败：内容类型扩展名不应带前导点")
        packaged = json.loads(zf.read("extension/package.json").decode("utf-8"))
        if packaged.get("version") != meta["version"]:
            raise SystemExit("[build] VSIX 校验失败：打包的 package.json 版本与清单不一致")


def build(out: Path) -> Path:
    missing = [name for name in (*PACKAGE_FILES, "LICENSE") if not (ROOT / name).is_file()]
    if missing:
        raise SystemExit("[build] 缺少待打包文件：" + ", ".join(missing))
    meta = load_metadata()
    if out is None:
        out = ROOT / f"{APP_NAME}-{meta['version']}.vsix"
    out = out.resolve()
    out.parent.mkdir(parents=True, exist_ok=True)

    payload = {name: (ROOT / name).read_bytes() for name in PACKAGE_FILES}
    payload["LICENSE.txt"] = (ROOT / "LICENSE").read_bytes()
    suffixes = {Path(name).suffix.lower() for name in payload} | {".vsixmanifest"}
    manifest_xml = build_manifest(meta).encode("utf-8")
    content_types_xml = build_content_types(suffixes).encode("utf-8")
    expected = {"[Content_Types].xml", "extension.vsixmanifest"} | {
        f"extension/{name}" for name in payload
    }

    tmp = out.with_name(out.name + ".tmp")
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
            write_entry(zf, "[Content_Types].xml", content_types_xml)
            write_entry(zf, "extension.vsixmanifest", manifest_xml)
            for name in payload:
                write_entry(zf, f"extension/{name}", payload[name])
        verify_vsix(tmp, meta, expected)
        os.replace(tmp, out)
        verify_vsix(out, meta, expected)
    finally:
        if tmp.exists():
            tmp.unlink()

    print(f"[build] 已生成 {out}")
    print(f"[build] 标识 {meta['publisher']}.{meta['name']} 版本 {meta['version']}")
    for name in payload:
        print(f"  extension/{name}  {len(payload[name]):,} bytes")
    print(f"[build] 大小 {out.stat().st_size:,} bytes，共 {len(expected)} 个文件")
    return out


def main() -> int:
    parser = argparse.ArgumentParser(
        description="PlotTrace VSIX 打包脚本（仅使用 Python 标准库）"
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="输出 VSIX 路径（默认：项目根目录 PlotTrace-<version>.vsix）",
    )
    args = parser.parse_args()
    build(args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
