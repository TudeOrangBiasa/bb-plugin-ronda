package main

import (
	"math"
	"strings"
	"testing"
)

// Fixtures mirror the TS test intent:
// - meminfo shapes from lib/memory.ts parseMeminfo / sampleLinux tests
// - cadence expectations from test/cadence.test.mjs (sampleSeconds=10)
// - classification near-misses from test/classify.test.mjs

const healthyMeminfo = `MemTotal:       16384000 kB
MemFree:         1048576 kB
MemAvailable:    8388608 kB
Buffers:          262144 kB
Cached:          4194304 kB
SwapCached:            0 kB
SwapTotal:       4194304 kB
SwapFree:        4194304 kB
Zswap:                 0 kB
SunReclaim:       131072 kB
`

const pressuredMeminfo = `MemTotal:       16384000 kB
MemFree:          524288 kB
MemAvailable:    1048576 kB
Buffers:          131072 kB
Cached:           917504 kB
SwapTotal:       4194304 kB
SwapFree:        2097152 kB
Zswap:                 0 kB
SunReclaim:       131072 kB
`

const watchMeminfo = `MemTotal:       16384000 kB
MemFree:         1048576 kB
MemAvailable:    4194304 kB
Buffers:          131072 kB
Cached:          1966080 kB
SwapTotal:       4194304 kB
SwapFree:        4194304 kB
Zswap:                 0 kB
`

func sampleFromMeminfo(t *testing.T, text string) MemorySample {
	t.Helper()
	info := parseMeminfo(text)
	return buildSampleLinux(info, 0, 0, nil)
}

func TestParseMeminfoAndHealthySample(t *testing.T) {
	// Mirrors lib/memory.ts parseMeminfo (kB -> bytes) and sampleLinux derivation.
	info := parseMeminfo(healthyMeminfo)
	if got := info["memtotal"]; got != 16384000*1024 {
		t.Fatalf("memtotal = %d, want %d", got, int64(16384000*1024))
	}
	if got := info["memavailable"]; got != 8388608*1024 {
		t.Fatalf("memavailable = %d, want %d", got, int64(8388608*1024))
	}
	s := sampleFromMeminfo(t, healthyMeminfo)
	// sampleLinux: headroom = MemAvailable when present (memory.ts L204).
	if s.HeadroomBytes != 8388608*1024 || s.AvailableBytes != s.HeadroomBytes {
		t.Fatalf("headroom = %d avail = %d", s.HeadroomBytes, s.AvailableBytes)
	}
	// sampleLinux: cachedFile = Cached+Buffers; used = total-free-cachedFile (L198,205).
	wantCached := int64((4194304 + 262144) * 1024)
	if s.CachedFileBytes != wantCached {
		t.Fatalf("cachedFile = %d want %d", s.CachedFileBytes, wantCached)
	}
	wantUsed := int64(16384000-1048576-(4194304+262144)) * 1024
	if s.UsedBytes != wantUsed {
		t.Fatalf("used = %d want %d", s.UsedBytes, wantUsed)
	}
	// Linux zeros/nulls from sampleLinux: purgeable 0, compressionRatio 1, kernel null.
	if s.PurgeableBytes != 0 || s.CompressionRatio != 1 || s.KernelPressure != nil {
		t.Fatalf("purgeable=%d ratio=%v kernel=%v", s.PurgeableBytes, s.CompressionRatio, s.KernelPressure)
	}
	p := evaluatePressure(s, defaultThresholds())
	if p.Level != LevelOK {
		t.Fatalf("healthy level = %s reason=%s signals=%v", p.Level, p.Reason, p.Signals)
	}
	if needsProcessTable(p.Level) {
		t.Fatal("healthy machine must stay on totals-only tier (server.ts guard L1361)")
	}
}

func TestPressuredTierAndCadence(t *testing.T) {
	// gradeHeadroom: 1 GiB headroom equals floor/3 with default floor 3 GiB
	// (lib/pressure.ts gradeHeadroom, DEFAULT_THRESHOLDS) => critical.
	// gradePercent: used fraction about 90.4% => warn. Worst wins => critical.
	s := sampleFromMeminfo(t, pressuredMeminfo)
	p := evaluatePressure(s, defaultThresholds())
	if p.Level != LevelCritical {
		t.Fatalf("level = %s want critical, signals=%v", p.Level, p.Signals)
	}
	if len(p.Signals) == 0 || p.Signals[0].Source != "headroom" {
		t.Fatalf("worst signal should be headroom first, got %+v", p.Signals)
	}
	if !needsProcessTable(p.Level) {
		t.Fatal("critical must need process table tier")
	}
}

func TestWatchTier(t *testing.T) {
	// used fraction about 80.8% crosses watchPercent 75 only (pressure.ts gradePercent).
	s := sampleFromMeminfo(t, watchMeminfo)
	p := evaluatePressure(s, defaultThresholds())
	if p.Level != LevelWatch {
		t.Fatalf("level = %s want watch, signals=%v", p.Level, p.Signals)
	}
}

func TestCadenceMirrorsPolicy(t *testing.T) {
	// Verbatim expectations from test/cadence.test.mjs for lib/policy.ts cadenceMs.
	if got := cadenceMs(10, LevelCritical); got != 10000 {
		t.Fatalf("critical cadence %d", got)
	}
	if got := cadenceMs(10, LevelWarn); got != 10000 {
		t.Fatalf("warn cadence %d", got)
	}
	if got := cadenceMs(10, LevelWatch); got != 20000 {
		t.Fatalf("watch cadence %d", got)
	}
	if got := cadenceMs(10, LevelOK); got != 60000 {
		t.Fatalf("ok cadence %d", got)
	}
}

func TestSwapRateSignalWithoutCursorIsZero(t *testing.T) {
	// Stateless first sample: sampleLinux rates are 0 when previous is nil
	// (lib/memory.ts L232-235), so gradeSwapRate (pressure.ts) cannot fire.
	s := sampleFromMeminfo(t, healthyMeminfo)
	if s.SwapInRate != 0 || s.SwapOutRate != 0 {
		t.Fatalf("rates should be 0, got in=%v out=%v", s.SwapInRate, s.SwapOutRate)
	}
	// With a real rate at the warn limit, gradeSwapRate fires (pressure.ts).
	s.SwapInRate = float64(200*1024*1024) / 60.0
	p := evaluatePressure(s, defaultThresholds())
	if p.Level != LevelWarn {
		t.Fatalf("swap-rate level = %s want warn, signals=%v", p.Level, p.Signals)
	}
}

func TestRateRuleMirrorsMemoryRate(t *testing.T) {
	// lib/memory.ts rate(): backwards counter or no elapsed -> 0.
	if got := rateBytesPerSec(100, 200, 1000, 4096); got != 0 {
		t.Fatalf("backwards rate %v want 0", got)
	}
	if got := rateBytesPerSec(200, 100, 0, 4096); got != 0 {
		t.Fatalf("zero-elapsed rate %v want 0", got)
	}
	if got := rateBytesPerSec(200, 100, 1000, 4096); got != 100*4096 {
		t.Fatalf("rate %v want %v", got, float64(100*4096))
	}
}

func TestParsePortsMirrorsPolicy(t *testing.T) {
	// Expectations from test/cadence.test.mjs for lib/policy.ts parsePorts.
	if got := parsePorts("3000"); len(got) != 1 || !got[3000] {
		t.Fatalf("3000 -> %v", got)
	}
	if got := parsePorts("8080-8082"); len(got) != 3 {
		t.Fatalf("range -> %v", got)
	}
	if got := parsePorts(""); len(got) != 0 {
		t.Fatalf("empty -> %v", got)
	}
	if got := parsePorts("abc"); len(got) != 0 {
		t.Fatalf("abc -> %v", got)
	}
	if got := parsePorts("8080-3000"); len(got) != 0 {
		t.Fatalf("reversed -> %v", got)
	}
	if got := parsePorts("1-65535"); len(got) != 0 {
		t.Fatalf("absurd range -> %v", got)
	}
	if got := parsePorts("99999"); len(got) != 0 {
		t.Fatalf("99999 -> %v", got)
	}
}

func TestParseLinesMirrorsPolicy(t *testing.T) {
	got := parseLines("a\n\n  b  \n# note\nc")
	want := []string{"a", "b", "c"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("parseLines %v want %v", got, want)
	}
	if got := parseLines(""); len(got) != 0 {
		t.Fatalf("empty %v", got)
	}
}

func TestFormatMirrorsFormatTS(t *testing.T) {
	if got := formatBytes(512); got != "512 B" {
		t.Fatalf("512 -> %q", got)
	}
	if got := formatBytes(1024); got != "1.00 KB" {
		t.Fatalf("1024 -> %q", got)
	}
	if got := formatPercent(0.5, 1); got != "50.0%" {
		t.Fatalf("50%% -> %q", got)
	}
	if got := formatRate(0); got != "0" {
		t.Fatalf("rate0 -> %q", got)
	}
}

// JS Number.prototype.toFixed (lib/format.ts) rounds exact ties up on the
// magnitude; Go %f rounds half to even. These are the parity-reviewer's
// proven tie values (all integer KiB totals).
func TestFormatBytesTieRoundingMirrorsToFixed(t *testing.T) {
	cases := []struct {
		bytes float64
		want  string
	}{
		{105381888, "101 MB"}, // 100.5 MB
		{52690944, "50.3 MB"}, // 50.25 MB
		{36962304, "35.3 MB"}, // 35.25 MB
		{106430464, "102 MB"}, // 101.5 MB (control, both rules agree)
		{-105381888, "-101 MB"},
	}
	for _, c := range cases {
		if got := formatBytes(c.bytes); got != c.want {
			t.Errorf("formatBytes(%v) = %q want %q (TS toFixed)", c.bytes, got, c.want)
		}
	}
	if got := formatFixed(2.5, 0); got != "3" {
		t.Errorf("formatFixed(2.5,0) = %q want 3", got)
	}
	if got := formatFixed(-2.5, 0); got != "-3" {
		t.Errorf("formatFixed(-2.5,0) = %q want -3", got)
	}
	if got := formatFixed(50.25, 1); got != "50.3" {
		t.Errorf("formatFixed(50.25,1) = %q want 50.3", got)
	}
	// Non-finite placeholder behavior preserved from slice 1.
	if got := formatBytes(math.NaN()); got != "-" {
		t.Errorf("formatBytes(NaN) = %q want -", got)
	}
}

const psFixture = `    PID    PPID   RSS COMMAND         COMMAND
1001       1 204800 node            node server.js --port 3000
1002       1 153600 opencode        opencode serve --stdio
1003       1 102400 chromium        /usr/bin/chromium --remote-debugging-port=9222 --user-data-dir=/home/x/.cache/ms-playwright/profile
1004       1 102400 chromium        /usr/bin/chromium --profile-directory=Default
1005       1  51200 dockerd         /usr/bin/dockerd --host=unix:///var/run/docker.sock
1006       1  51200 containerd      /usr/bin/containerd
1007       1 256000 code            /usr/share/code/code --reuse-window
1008    1007 128000 Electron        /Applications/Visual Studio Code.app/Contents/MacOS/Electron
1009       1 204800 next-server     next-server (v16.3.4)
1010       1  51200 node            node /repo/node_modules/.bin/next dev -p 4899
1011       1  51200 sh              sh -c npx tsc --noEmit
1012       1  51200 esbuild         /repo/node_modules/@esbuild/linux-x64/bin/esbuild --service=0.25.0 --ping
1013       1 102400 tsc             /repo/node_modules/.bin/tsc --noEmit
1014       1 102400 node            node /repo/node_modules/jest/bin/jest.js --runInBand
1015       1  64000 systemd         /usr/lib/systemd/systemd --system
1017       1 102400 chrome-headless-shell /opt/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell --headless=old --no-sandbox --remote-debugging-pipe
1018    1004  51200 Chromium        /opt/chromium/Chromium --type=renderer --headless
1019       1 900000 node            node /home/demo/bb-app/server/dist/index.js
`

func kindOfCommand(command string) ProcessKind {
	return classifyKind(command, processName(command))
}

func TestClassifyDirectMirrorsTS(t *testing.T) {
	// Cases adapted from test/classify.test.mjs (lib/procs.ts classify order).
	cases := []struct {
		command string
		want    ProcessKind
	}{
		{"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", KindBrowser},
		{"/Applications/Safari.app/Contents/MacOS/Safari", KindBrowser},
		{"/Users/x/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell --headless=old --no-sandbox --remote-debugging-pipe", KindBrowserAutomation},
		{"/Users/x/Library/Caches/ms-playwright/chromium-1234/chrome-mac/Chromium.app/Contents/MacOS/Chromium --type=renderer --headless", KindBrowser},
		{"next-server (v16.3.4)", KindDevServer},
		{"node /repo/node_modules/.bin/next dev -p 4899", KindDevServer},
		{"/Applications/bb.app/Contents/MacOS/bb /Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/server/dist/index.js", KindBB},
		{"/Applications/Docker.app/Contents/MacOS/com.docker.backend", KindContainer},
		{"/Applications/Visual Studio Code.app/Contents/MacOS/Electron", KindEditor},
		{"/Applications/Xcode.app/Contents/MacOS/Xcode", KindEditor},
		{"sh -c npx tsc --noEmit", KindOther},
		{"/repo/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.25.0 --ping", KindOther},
		{"/repo/node_modules/.bin/tsc --noEmit", KindToolchain},
		{"python3 train.py", KindOther},
	}
	for _, c := range cases {
		if got := kindOfCommand(c.command); got != c.want {
			t.Errorf("classify(%q) = %s, want %s (name=%q)", c.command, got, c.want, processName(c.command))
		}
	}
	// System is matched on name, not path (lib/procs.ts SYSTEM_PATTERNS).
	if got := classifyKind("/usr/libexec/launchd", "launchd"); got != KindSystem {
		t.Errorf("launchd = %s want system", got)
	}
	if got := classifyKind("node /repo/launchd-helper.js", "node"); got != KindOther {
		t.Errorf("launchd-helper mention = %s want other", got)
	}
}

func TestProcessNameMirrorsTS(t *testing.T) {
	cases := map[string]string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome":                                                          "Google Chrome",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer":                                          "Google Chrome",
		"/Applications/bb.app/Contents/Frameworks/bb Helper (Renderer).app/Contents/MacOS/bb Helper (Renderer) --type=renderer": "bb Helper",
		"next-server (v16.3.4)":                            "next-server",
		"/opt/homebrew/Cellar/node/26.5.0/bin/node --test": "node",
	}
	for in, want := range cases {
		if got := processName(in); got != want {
			t.Errorf("processName(%q) = %q want %q", in, got, want)
		}
	}
}

func TestNameFromArgv0Live(t *testing.T) {
	// Live /proc: exact argv0 basename, no space heuristic. Node's Linux comm
	// is the thread name "MainThread", which must not become the row name.
	if got := nameFromArgv0("/usr/bin/node"); got != "node" {
		t.Fatalf("node argv0 = %q", got)
	}
	if got := nameFromArgv0("/home/x/.opencode/bin/opencode"); got != "opencode" {
		t.Fatalf("opencode argv0 = %q", got)
	}
	if got := nameFromArgv0("next-server (v16.3.4)"); got != "next-server" {
		t.Fatalf("next-server argv0 = %q", got)
	}
}

func TestParsePortThreadEtimeMirrorsTS(t *testing.T) {
	if p := parsePort("node /repo/node_modules/.bin/next dev -p 4899"); p == nil || *p != 4899 {
		t.Errorf("port -p = %v want 4899", p)
	}
	if p := parsePort("vite --port=5173"); p == nil || *p != 5173 {
		t.Errorf("port = = %v want 5173", p)
	}
	if p := parsePort("next-server (v16.3.4)"); p != nil {
		t.Errorf("port none = %v", *p)
	}
	if id := parseThreadID("node /worktrees/thr_sh4y4rxjde-1/app/server.js"); id == nil || *id != "thr_sh4y4rxjde" {
		t.Errorf("thread = %v", id)
	}
	if got := parseEtime("01:02:03"); got != 3723 {
		t.Errorf("etime 01:02:03 = %v want 3723", got)
	}
	if got := parseEtime("2-03:04:05"); got != float64(2*86400+3*3600+4*60+5) {
		t.Errorf("etime days = %v", got)
	}
}

func TestPsFixtureClassification(t *testing.T) {
	rows, err := parsePs(strings.NewReader(psFixture))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 18 {
		t.Fatalf("parsed %d rows want 18 (header skipped)", len(rows))
	}
	byPID := map[int]ProcessRow{}
	for _, r := range rows {
		byPID[r.PID] = enrichRow(r, nil, nil)
	}
	want := map[int]ProcessKind{
		1001: KindOther,             // plain node server: falls through (procs.ts classify default)
		1002: KindAgent,             // opencode: AGENT_PATTERNS, never disposable (relieve.ts excludes agent)
		1003: KindBrowserAutomation, // chromium + remote-debugging + playwright user-data-dir: isAutomationBrowser
		1004: KindBrowser,           // plain chromium (Linux ext for INTERACTIVE_BROWSER): protected browser
		1005: KindContainer,         // dockerd (Linux ext; TS matches only com.docker/containerd)
		1006: KindContainer,         // containerd: TS CONTAINER_PATTERNS
		1007: KindEditor,            // linux code binary (Linux ext; TS editor patterns are macOS paths)
		1008: KindEditor,            // Visual Studio Code path: TS EDITOR_PATTERNS
		1009: KindDevServer,         // next-server: TS DEV_SERVER_PATTERNS
		1010: KindDevServer,         // next dev -p 4899
		1011: KindOther,             // sh -c: INTERPRETER_NAMES on comm, never its arguments
		1012: KindOther,             // esbuild --service: TOOL_SERVICE_PATTERNS before toolchain
		1013: KindToolchain,         // tsc --noEmit
		1014: KindTestRunner,        // jest in path: TEST_RUNNER_PATTERNS
		1015: KindSystem,            // systemd name: SYSTEM_PATTERNS
		1017: KindBrowserAutomation, // chrome-headless-shell spelling: isAutomationBrowser
		1018: KindBrowser,           // --type=renderer child: excluded from automation, labelled browser
		1019: KindBB,                // bb-app/server/dist path: BB_PATTERNS, before agent
	}
	for pid, wk := range want {
		r, ok := byPID[pid]
		if !ok {
			t.Errorf("pid %d missing", pid)
			continue
		}
		if r.Kind != wk {
			t.Errorf("pid %d kind=%s want %s (name=%q cmd=%q)", pid, r.Kind, wk, r.Name, r.Command)
		}
	}
	// Protected (never disposable) classes are labelled, not dropped, and carry
	// the authorize() refusal from lib/relieve.ts.
	for _, pid := range []int{1002, 1004, 1005, 1006, 1007, 1008, 1015, 1019} {
		r := byPID[pid]
		if r.DisposableKind || !r.Protected {
			t.Errorf("pid %d (%s) disposable=%v protected=%v want protected", pid, r.Kind, r.DisposableKind, r.Protected)
		}
		if r.Refusal == nil || !strings.Contains(*r.Refusal, "never terminated") {
			t.Errorf("pid %d refusal=%v want never-terminated", pid, r.Refusal)
		}
	}
	// Disposable kinds per lib/relieve.ts.
	for _, pid := range []int{1003, 1009, 1010, 1013, 1014, 1017} {
		r := byPID[pid]
		if !r.DisposableKind || r.Protected {
			t.Errorf("pid %d (%s) disposable=%v protected=%v want disposable kind", pid, r.Kind, r.DisposableKind, r.Protected)
		}
	}
	// Node server port parsed (lib/procs.ts parsePort) but kind stays other.
	if p := byPID[1001].Port; p == nil || *p != 3000 {
		t.Errorf("node server port = %v want 3000", byPID[1001].Port)
	}
	if p := byPID[1010].Port; p == nil || *p != 4899 {
		t.Errorf("next dev port = %v want 4899", byPID[1010].Port)
	}
	// Sorted by RSS desc: BB server (900000 KiB) first, then the 256000 KiB editor.
	sortByRSSDesc(rows)
	if rows[0].PID != 1019 {
		t.Errorf("top by RSS pid=%d want 1019", rows[0].PID)
	}
	// byKind totals retain protected kinds (totalsByKind intent, procs.ts).
	totals := totalsByKind(rows)
	seen := map[ProcessKind]bool{}
	for _, kt := range totals {
		seen[kt.Kind] = true
	}
	for _, k := range []ProcessKind{KindAgent, KindContainer, KindEditor, KindBrowser, KindSystem, KindBB} {
		if !seen[k] {
			t.Errorf("byKind missing protected kind %s (totals=%v)", k, totals)
		}
	}
}

func TestEnrichProtectedPort(t *testing.T) {
	// lib/relieve.ts authorize(): a protected port refuses even a disposable kind.
	rows, err := parsePs(strings.NewReader(psFixture))
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if r.PID == 1010 {
			got := enrichRow(r, parsePorts("4899"), nil)
			if !got.Protected || got.Refusal == nil || !strings.Contains(*got.Refusal, "protected port") {
				t.Fatalf("protected-port enrich = %+v refusal=%v", got, got.Refusal)
			}
			return
		}
	}
	t.Fatal("pid 1010 not found")
}

func TestExtendedPsFormatCompat(t *testing.T) {
	// Bonus compat: lib/procs.ts readProcesses() ps shape (pid ppid rss etime pcpu user command).
	line := " 2001 2000 102400 01:02:03 12.5 demo node /repo/server.js\n"
	rows, err := parsePs(strings.NewReader(line))
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows=%v err=%v", rows, err)
	}
	r := rows[0]
	if r.AgeSeconds != 3723 || r.CPUPercent != 12.5 || r.User != "demo" || r.Name != "node" {
		t.Fatalf("extended row = %+v", r)
	}
	if r.RSSBytes != 102400*1024 {
		t.Fatalf("rss = %d", r.RSSBytes)
	}
}
