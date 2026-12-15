#!/bin/zsh
# Bounded VS Code extension-host journey for the FINAL packaged VSIX.
# Prereq: bun run build && bun packages/vscode/scripts/package.ts
# Installs artifacts/anana-vscode-<version>.vsix into an isolated profile, launches a
# separate stock VS Code instance with the runner below, and exits with its status.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
APP="/Applications/Visual Studio Code.app"
CODE_CLI="$APP/Contents/Resources/app/bin/code"
CODE_BIN="$APP/Contents/MacOS/Code"
T=$ROOT/.groundwork/tmp/vscode-final
EVIDENCE=${GROUNDWORK_EVIDENCE_DIR:-$T/evidence}
VERSION=$(node -p "require('$ROOT/packages/vscode/package.json').version")
VSIX=$ROOT/artifacts/anana-vscode-$VERSION.vsix
FIXTURE=$ROOT/../anana-marketplace/extensions/release-radar
PORT=${VSCODE_HOST_CDP_PORT:-9339}

[[ -f $VSIX ]] || { echo "Missing $VSIX; run build and package first" >&2; exit 2; }
[[ -f $FIXTURE/main.ana ]] || { echo "Missing fixture $FIXTURE" >&2; exit 2; }

rm -rf $T/ud $T/ext $T/ws $T/runner
mkdir -p $T/ws/lib $T/runner $EVIDENCE
cp $FIXTURE/manifest.json $FIXTURE/main.ana $T/ws/
cp $FIXTURE/lib/release-helpers.ana $T/ws/lib/
if [[ ${ANANA_HOST_PERSIST_ONLY:-} == 1 ]]; then
  BUDGET=$ROOT/../anana-marketplace/extensions/budget-planner
  mkdir -p $T/ws/budget
  cp $BUDGET/manifest.json $BUDGET/main.ana $T/ws/budget/
fi
if [[ ${ANANA_HOST_SUPPORT_ONLY:-} == 1 ]]; then
  # Controlled editor-support fixture; manifest reused from budget-planner (same scene name).
  mkdir -p $T/ws/support
  cp $ROOT/../anana-marketplace/extensions/budget-planner/manifest.json $T/ws/support/
  cat > $T/ws/support/main.ana <<'ANA'
let { Money } = @import("std.data")
let { command } = @import("core.triggers")
let { MoneyField, Panel, Stack, Metric, Actions, Action } = @import("core.ui")

component BudgetFields(bind budget: Money, bind spent: Money) {
	<MoneyField title="Budget" bind:value={budget} commit="blur" />
	<MoneyField title="Spent so far" bind:value={spent} commit="blur" />
}

scene BudgetPlanner on command("Budget planner") {
	state budget: Money = Money(5000) with persist
	state spent: Money = Money(0) with persist
	load remaining: Money = budget - spent with debounce(1.seconds), cache(5.minutes)

	action reset_spent() {
		spent = Money(0)
	}

	on mount {
		let persist = 0
		spent = Money(persist)
	}

	view {
		let heading = "Budget planner".replace("planner", "probe")

		<Panel title="{heading}">
			<Stack direction="horizontal" gap="normal">
				<Metric label="Spent" value="{spent}" />
				<Metric label="Left" value="Left {remaining}" />
			</Stack>
			<BudgetFields bind:budget={budget} bind:spent={spent} />
			<Actions>
				<Action title="Reset spent" tone="danger" on:press={reset_spent} />
			</Actions>
		</Panel>
	}
}
ANA
fi
cp $ROOT/.groundwork/scripts/vscode-host-runner.cjs $T/runner/index.cjs
# extensionDevelopmentPath must be an extension; this empty one only hosts the runner.
print '{"name":"anana-host-runner","publisher":"local","version":"0.0.0","engines":{"vscode":"^1.101.0"}}' > $T/runner/package.json

{
  print "vscode: $("$CODE_CLI" --version | head -1)"
  print "vsix: $VSIX"
  print "vsix_sha256: $(shasum -a 256 $VSIX | cut -d' ' -f1)"
  print "dist_server_sha256: $(unzip -p $VSIX extension/dist/server.cjs | shasum -a 256 | cut -d' ' -f1)"
  print "dist_extension_sha256: $(unzip -p $VSIX extension/dist/extension.cjs | shasum -a 256 | cut -d' ' -f1)"
} > $EVIDENCE/origin.txt
VSIX_SHA=$(shasum -a 256 $VSIX | cut -d' ' -f1)
if [[ -n ${ANANA_HOST_REJECT_SHA:-} && $VSIX_SHA == $ANANA_HOST_REJECT_SHA ]]; then
  echo "VSIX $VSIX_SHA is the rejected stale artifact; rebuild and repack first" | tee -a $EVIDENCE/origin.txt >&2
  exit 3
fi
print "mode: ${ANANA_HOST_VISUAL_ONLY:+visual-only}${ANANA_HOST_PERSIST_ONLY:+persist-only}${ANANA_HOST_SUPPORT_ONLY:+editor-support}" >> $EVIDENCE/origin.txt
"$CODE_CLI" --user-data-dir $T/ud --extensions-dir $T/ext --install-extension $VSIX --force \
  > $EVIDENCE/install.log 2>&1
mkdir -p $T/ud/User
print '{"workbench.colorTheme":"Default Dark Modern","workbench.startupEditor":"none","telemetry.telemetryLevel":"off","update.mode":"none","extensions.autoUpdate":false,"window.restoreWindows":"none","editor.fontSize":14}' \
  > $T/ud/User/settings.json

set +e
ANANA_HOST_PERSIST_ONLY=${ANANA_HOST_PERSIST_ONLY:-} ANANA_HOST_SUPPORT_ONLY=${ANANA_HOST_SUPPORT_ONLY:-} ANANA_HOST_EVIDENCE=$EVIDENCE ANANA_HOST_CDP_PORT=$PORT ANANA_HOST_EXT_DIR=$T/ext \
  "$CODE_BIN" --user-data-dir $T/ud --extensions-dir $T/ext --new-window \
  --disable-workspace-trust --skip-welcome --skip-release-notes --disable-gpu-sandbox \
  --remote-debugging-port=$PORT \
  --extensionDevelopmentPath=$T/runner --extensionTestsPath=$T/runner/index.cjs \
  $T/ws > $EVIDENCE/vscode.log 2>&1
STATUS=$?
set -e
cp -R $T/ud/logs $EVIDENCE/vscode-logs 2>/dev/null || true
cat $EVIDENCE/results.json 2>/dev/null || tail -40 $EVIDENCE/vscode.log
exit $STATUS
