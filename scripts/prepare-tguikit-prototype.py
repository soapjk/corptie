"""Stage a local-only TGUIKit package and print its path for CORPTIE_TGUIKIT_PACKAGE."""
from pathlib import Path
import argparse
import shutil
import subprocess
import tempfile

TELEGRAM_MAC_REVISION = "580fadbd038c8c83268fa4954e9968004c1521fb"

parser = argparse.ArgumentParser()
parser.add_argument("telegram_macos", type=Path)
parser.add_argument("telegram_ios", type=Path)
args = parser.parse_args()
revision = subprocess.check_output(
    ["git", "-C", str(args.telegram_macos), "rev-parse", "HEAD"], text=True
).strip()
if revision != TELEGRAM_MAC_REVISION:
    parser.error(f"Expected Telegram Mac {TELEGRAM_MAC_REVISION}, found {revision}")
root = Path(tempfile.mkdtemp(prefix="corptie-tguikit-"))
ignore = shutil.ignore_patterns(".build", ".swiftpm", ".git")
for name in ("TGUIKit", "Strings", "Colors", "ColorPalette", "KeyboardKey", "ObjcUtils", "ImageDecodeXPC"):
    shutil.copytree(args.telegram_macos / "packages" / name, root / "packages" / name, ignore=ignore)
shutil.copytree(args.telegram_ios / "submodules/SSignalKit",
                root / "submodules/telegram-ios/submodules/SSignalKit", ignore=ignore)
sources = root / "packages/TGUIKit/Sources"
# ChatUI's AI conversation geometry depends only on Cocoa and TGUIKit.
# Expose its existing entry points in the staged package, without copying
# Telegram account or history models into the application.
reading_source = subprocess.check_output(
    ["git", "-C", str(args.telegram_macos), "show",
     f"{TELEGRAM_MAC_REVISION}:packages/ChatUI/Sources/ChatUI/ChatReadingSpace.swift"],
    text=True,
).replace("import TGUIKit\n", "")
for declaration in (
    "final class ChatReadingSpace", "init(table:", "func perform(at ",
    "func attach(_ view:", "func reset()", "func required()", "func adopt(",
    "func begin(anchor:", "func transfer(to ", "var isActive:",
    "private(set) var anchor:",
):
    if reading_source.count(declaration) != 1:
        parser.error(f"Unexpected upstream declaration: {declaration}")
    reading_source = reading_source.replace(declaration, "public " + declaration)
(sources / "ChatReadingSpace.swift").write_text(reading_source)
audit = sources / "ContentsColorSpaceAudit.swift"
source = audit.read_text()
audit.write_text(source[:source.index('@_cdecl("tg_contents_colorspace_audit_write")')] + "#endif\n")
saver = sources / "WindowSaver.swift"
source = saver.read_text()
saver.write_text(source[:source.index("    public func save()")] + "    public func save() {}\n}\n")
# Only the client library is linked by TGUIKit. Server/benchmark targets
# pull in native codec builds that the conversation prototype never uses.
(root / "packages/ImageDecodeXPC/Package.swift").write_text("""// swift-tools-version:5.5
import PackageDescription
let package = Package(name: "ImageDecodeXPC", platforms: [.macOS(.v10_13)],
    products: [.library(name: "ImageDecodeXPC", targets: ["ImageDecodeXPC"])],
    targets: [.target(name: "ImageDecodeTransport"),
              .target(name: "ImageDecodeXPC", dependencies: ["ImageDecodeTransport"])])
""")
print(root / "packages/TGUIKit")
