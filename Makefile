# Corptie 一键命令入口（make <target>）
# 常用：
#   make dev        — 一键启动 Development 版本（自动起后端 + app）
#   make restart    — 重新编译 + 重启 Development（改代码后）
#   make build      — 只编译 macOS app
#   make test       — 跑后端测试
#   make production — 重建 + 安装 + 重启正式版（含安全停机检查）
#   make package    — 打包正式版安装包（PKG + DMG）
# 全部脚本在 scripts/ 下，详见 scripts/README.md。

.PHONY: dev restart build test backend-dev backend-prod production package check-production help mobile
export DEVICE TEAM

mobile: ## 检查真机、编译签名、安装启动（可选 DEVICE=设备名或UDID TEAM=团队ID）
	node scripts/run-mobile.mjs

dev: ## 一键启动 Development（后端 + app）
	./scripts/run-development.sh

restart: ## 重新编译 + 重启 Development
	./scripts/restart-macos-development.sh

build: ## 只编译 macOS app（debug）
	cd apps/macos && swift build --build-system native --sdk "$$(xcrun --sdk macosx --show-sdk-path)"

test: ## 跑后端测试
	cd apps/backend && npm test

# Re-plan the selected targets while retaining the development object cache.
.PHONY: test-macos benchmark-resize
MAC_TEST = swift test --package-path apps/macos --build-system native --disable-build-manifest-caching --sdk "$$(xcrun --sdk macosx --show-sdk-path)"

test-macos: ## Debug 增量测试（SUITE=all/app/timeline/resize/session/workspace/composer/computer，FILTER=用例正则）
	@CORPTIE_MAC_TEST_SUITE="$${SUITE:-all}" CORPTIE_RESIZE_BENCHMARK=0 $(MAC_TEST) -c debug $${FILTER:+--filter "$$FILTER"}

benchmark-resize: ## Release 离线缩放基准（默认会话缩放，可用 FILTER 指定分段或新会话基准）
	@CORPTIE_MAC_TEST_SUITE=resize CORPTIE_ENV=development CORPTIE_BACKEND_PORT=1 \
		CORPTIE_DEVELOPMENT_LAUNCH_MODE=background CORPTIE_RESIZE_BENCHMARK=1 \
		$(MAC_TEST) -c release -Xswiftc -DCORPTIE_RESIZE_PROFILE \
		--filter "$${FILTER:-ConversationResizeBenchmarkTests/testConversationResizeCosts}"

backend-dev: ## 单独启动 Development 后端
	./scripts/start-backend-development.sh

backend-prod: ## 单独启动正式版后端
	./scripts/start-backend-production.sh

production: ## 重建 + 安装 + 重启正式版
	node scripts/check-database-boundary.mjs
	CORPTIE_ALLOW_ADHOC_PACKAGE="$${CORPTIE_ALLOW_ADHOC_PACKAGE:-1}" ./scripts/rebuild-install-restart-production.sh

check-production: ## 只检查正式版是否有未完成会话
	./scripts/rebuild-install-restart-production.sh --check-only

package: ## 打包正式版安装包（PKG + DMG）
	./scripts/package-macos-installer.sh

help: ## 显示帮助
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'
