package main

import (
	"bufio"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// ProcessKind mirrors lib/contract.ts PROCESS_KINDS.
type ProcessKind string

const (
	KindAgent             ProcessKind = "agent"
	KindBB                ProcessKind = "bb"
	KindBrowserAutomation ProcessKind = "browser-automation"
	KindDevServer         ProcessKind = "dev-server"
	KindTestRunner        ProcessKind = "test-runner"
	KindToolchain         ProcessKind = "toolchain"
	KindContainer         ProcessKind = "container"
	KindBrowser           ProcessKind = "browser"
	KindEditor            ProcessKind = "editor"
	KindSystem            ProcessKind = "system"
	KindOther             ProcessKind = "other"
)

type ProcessRow struct {
	PID            int         `json:"pid"`
	PPID           int         `json:"ppid"`
	RSSBytes       int64       `json:"rssBytes"`
	AgeSeconds     float64     `json:"ageSeconds"`
	CPUPercent     float64     `json:"cpuPercent"`
	User           string      `json:"user"`
	Command        string      `json:"command"`
	Name           string      `json:"name"`
	Kind           ProcessKind `json:"kind"`
	ThreadID       *string     `json:"threadId"`
	Port           *int        `json:"port"`
	DisposableKind bool        `json:"killableKind"`
	Protected      bool        `json:"protected"`
	Refusal        *string     `json:"refusal"`
	// Phase 4: instantaneous CPU over the two-snapshot /proc window.
	// Nil when not sampled (ps fallback, darwin, pid vanished between
	// passes); never silently the lifetime CPUPercent above.
	InstantCPUPercent *float64 `json:"instantCpuPercent"`
	// Phase 4 (Linux live only): first 12 hex of the docker container id
	// from /proc/<pid>/cgroup, when resolvable.
	ContainerIDShort *string `json:"containerIdShort,omitempty"`
	// Phase 4 (Linux live only): /proc/<pid>/exe target ends " (deleted)".
	DeletedExe bool `json:"deletedExe,omitempty"`
}

// disposableKinds mirrors lib/relieve.ts: the only kinds a
// terminate candidate may ever have. Every other kind is refused by
// construction in authorize() with "<kind> processes are never terminated".
var disposableKinds = map[ProcessKind]bool{
	KindBrowserAutomation: true,
	KindDevServer:         true,
	KindTestRunner:        true,
	KindToolchain:         true,
}

// --- Regexes transcribed from lib/procs.ts (RE2-compatible; JS regexes there
// use no lookaround except processName, reimplemented by hand below). ---

var (
	// lib/procs.ts SYSTEM_PATTERNS (anchored, matched on name only).
	systemPattern = regexp.MustCompile(`^(kernel_task|launchd|logd|WindowServer|loginwindow|Finder|Dock|SystemUIServer|systemd|init|mds|mds_stores|mdworker\S*|spotlight\S*|backupd|coreaudiod|bluetoothd|WindowManager|Spotlight|cfprefsd|distnoted|securityd|opendirectoryd|powerd|kextd|diskarbitrationd|configd|syslogd|sshd|fseventsd)$`)
	// lib/procs.ts INTERPRETER_NAMES (anchored, matched on name only).
	interpreterPattern = regexp.MustCompile(`^(sh|bash|zsh|fish|dash|ksh|csh|tcsh|env|xargs|timeout|nohup|sudo|script|expect|login|tmux|screen)$`)
	// lib/procs.ts TOOL_SERVICE_PATTERNS.
	toolServicePattern = regexp.MustCompile(`(?i)(--service=|\btsserver\b|language-?server|\bwatchman\b|\bdaemon\b|--watch\b|\besbuild\b.*--serve)`)
	// lib/procs.ts AGENT_PATTERNS.
	agentPattern = regexp.MustCompile(`(?i)(claude-code|@anthropic-ai/claude-code|\bcodex\b|opencode|cursor-agent|amp\b|\bgemini-cli\b|aider)`)
	// lib/procs.ts DEV_SERVER_PATTERNS.
	devServerPattern = regexp.MustCompile(`(?i)(next-server|next(-router-worker)?\s+dev|\bvite\b|webpack(-dev-server)?|nodemon|ng serve|rails server|\bdjango\b.*runserver)`)
	// lib/procs.ts TEST_RUNNER_PATTERNS.
	testRunnerPattern = regexp.MustCompile(`(?i)(\bvitest\b|\bjest\b|--test-concurrency|node\s+--test|playwright\s+test|playwright[\\/]lib[\\/](worker|server)|mocha|pytest)`)
	// lib/procs.ts TOOLCHAIN_PATTERNS.
	toolchainPattern = regexp.MustCompile(`(?i)(\btsc\b|\beslint\b|\bprettier\b|\btsserver\b|typescript[\\/]lib|\bwebpack\b|\bturbopack\b|\brollup\b|\besbuild\b|gradle|\bcargo\b|\bgo build\b)`)
	// lib/procs.ts CONTAINER_PATTERNS, plus a stricter Linux extension below.
	containerPatternTS = regexp.MustCompile(`(?i)(com\.docker|docker-desktop|\bqemu\b|vpnkit|containerd|colima|\blima\b)`)
	// Stricter Linux extension (NOT in TS): dockerd is the Linux Docker daemon;
	// TS only matches com.docker/containerd, so dockerd fell to other. Labelling
	// it container is safer (still never disposable) and matches intent. See report.
	containerPatternLinuxExt = regexp.MustCompile(`(?i)(\bdockerd\b|containerd-shim)`)
	// lib/procs.ts EDITOR_PATTERNS.
	editorPatternTS = regexp.MustCompile(`(?i)(Visual Studio Code|Code Helper|\bXcode\b|IntelliJ|PyCharm|WebStorm|GoLand|\bzed\b|Cursor Helper|\bCursor\b.*Helper)`)
	// Stricter Linux extension (NOT in TS): VS Code on Linux runs as code/codium
	// from paths like /usr/share/code/code; TS patterns miss it. Safer to label
	// editor (protected) than other. See report.
	editorPatternLinuxExt = regexp.MustCompile(`(?i)(^|[/\s])(code|codium)([/\s]|$)|visual-studio-code|\bvscode\b`)
	// lib/procs.ts BB_PATTERNS (case-sensitive).
	bbPattern = regexp.MustCompile(`(bb\.app[\\/]Contents|\bbb Helper\b|bb-app[\\/]server[\\/]dist)`)
	// lib/procs.ts INTERACTIVE_BROWSER_PATTERNS (case-sensitive).
	interactiveBrowserPatternTS = regexp.MustCompile(`(Google Chrome|Safari|firefox|Firefox|Microsoft Edge|Arc|Brave Browser)`)
	// Stricter Linux extension (NOT in TS): plain linux chromium/google-chrome
	// binaries. Automation check runs first, so headless automation builds are
	// still browser-automation before this can label them browser.
	interactiveBrowserLinuxExt = regexp.MustCompile(`(?i)(^|[/\s])(chromium|google-chrome|chrome)([/\s]|$)|\bchromium\b`)
	// lib/procs.ts parsePort and parseThreadId.
	portPattern   = regexp.MustCompile(`(?:--port[= ]|-p\s+)(\d{2,5})\b`)
	threadPattern = regexp.MustCompile(`\b(thr_[a-z0-9]{8,})\b`)
	// lib/procs.ts isAutomationBrowser pieces.
	headlessShellPattern  = regexp.MustCompile(`chrome-headless-shell|headless_shell`)
	browserNamePattern    = regexp.MustCompile(`(?i)(Chrome|Chromium|firefox|webkit|msedge)`)
	automationFlagPattern = regexp.MustCompile(`(?i)(--headless|--remote-debugging-(port|pipe)|--user-data-dir=\S*(playwright|puppeteer|ms-playwright))`)
)

// isAutomationBrowser mirrors lib/procs.ts isAutomationBrowser exactly in order:
// --type= excludes (renderer child), headless-shell spellings qualify outright,
// otherwise a browser name plus an automation-only flag is required.
func isAutomationBrowser(command string) bool {
	if strings.Contains(command, "--type=") {
		return false
	}
	if headlessShellPattern.MatchString(command) {
		return true
	}
	if !browserNamePattern.MatchString(command) {
		return false
	}
	return automationFlagPattern.MatchString(command)
}

// classifyKind mirrors lib/procs.ts classify(command, name) in the same order.
// Comments name the TS pattern behind each step. Two Linux extensions are
// stricter (they label more processes protected: container/editor/browser,
// all outside the disposable set) and never widen the disposable set.
func classifyKind(command, name string) ProcessKind {
	if systemPattern.MatchString(name) {
		return KindSystem
	}
	if interpreterPattern.MatchString(name) {
		return KindOther
	}
	if toolServicePattern.MatchString(command) {
		return KindOther
	}
	if isAutomationBrowser(command) {
		return KindBrowserAutomation
	}
	if bbPattern.MatchString(command) {
		return KindBB
	}
	if agentPattern.MatchString(command) {
		return KindAgent
	}
	if containerPatternTS.MatchString(command) || containerPatternLinuxExt.MatchString(command) {
		return KindContainer
	}
	if editorPatternTS.MatchString(command) || editorPatternLinuxExt.MatchString(command) {
		return KindEditor
	}
	if devServerPattern.MatchString(command) {
		return KindDevServer
	}
	if testRunnerPattern.MatchString(command) {
		return KindTestRunner
	}
	if toolchainPattern.MatchString(command) {
		return KindToolchain
	}
	if interactiveBrowserPatternTS.MatchString(command) || interactiveBrowserLinuxExt.MatchString(command) {
		return KindBrowser
	}
	return KindOther
}

// processName mirrors lib/procs.ts processName. The TS boundary regex uses a
// lookahead (unsupported in RE2), so the scan is done by hand: argv0 ends at
// the first space that starts something not part of a path (a flag starting
// with - or /, or a VAR=value token). Basename, then a trailing "(...)" suffix
// is stripped (e.g. "next-server (v16.3.4)" -> "next-server").
func processName(command string) string {
	runes := []rune(command)
	boundary := -1
	for i := 0; i < len(runes); i++ {
		if !unicode.IsSpace(runes[i]) {
			continue
		}
		j := i + 1
		if j >= len(runes) {
			break
		}
		if runes[j] == '-' || runes[j] == '/' {
			boundary = i
			break
		}
		// \S*= ahead: an '=' inside the next whitespace-free token.
		k := j
		for k < len(runes) && !unicode.IsSpace(runes[k]) {
			if runes[k] == '=' {
				boundary = i
				break
			}
			k++
		}
		if boundary >= 0 {
			break
		}
	}
	argv0 := command
	if boundary >= 0 {
		argv0 = string(runes[:boundary])
	}
	argv0 = strings.TrimSpace(argv0)
	if base := nameFromArgv0(argv0); base != "" {
		return base
	}
	return argv0
}

// nameFromArgv0 is basename plus the trailing "(...)" strip from
// lib/procs.ts processName. Used for live /proc where argv0 is known exactly
// (first NUL-separated cmdline field), avoiding the space heuristic entirely.
func nameFromArgv0(argv0 string) string {
	base := strings.TrimSpace(argv0)
	if idx := strings.LastIndex(base, "/"); idx >= 0 {
		base = base[idx+1:]
	}
	base = strings.TrimSpace(base)
	if open := strings.LastIndex(base, "("); open >= 0 && strings.HasSuffix(base, ")") {
		base = strings.TrimSpace(base[:open])
	}
	return base
}

// parsePort mirrors lib/procs.ts parsePort.
func parsePort(command string) *int {
	m := portPattern.FindStringSubmatch(command)
	if m == nil {
		return nil
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n < 1 || n > 65535 {
		return nil
	}
	return &n
}

// parseThreadID mirrors lib/procs.ts parseThreadId.
func parseThreadID(command string) *string {
	m := threadPattern.FindStringSubmatch(command)
	if m == nil {
		return nil
	}
	s := m[1]
	return &s
}

// parseEtime mirrors lib/procs.ts parseEtime for [[dd-]hh:]mm:ss shapes.
func parseEtime(text string) float64 {
	trimmed := strings.TrimSpace(text)
	dayPart := ""
	clockPart := trimmed
	if idx := strings.Index(trimmed, "-"); idx >= 0 {
		dayPart = trimmed[:idx]
		clockPart = trimmed[idx+1:]
	}
	var seconds float64
	for _, part := range strings.Split(clockPart, ":") {
		n, err := strconv.ParseFloat(part, 64)
		if err != nil {
			n = 0
		}
		seconds = seconds*60 + n
	}
	if dayPart != "" {
		if d, err := strconv.ParseFloat(dayPart, 64); err == nil {
			seconds += d * 86400
		}
	}
	if seconds != seconds { // NaN
		return 0
	}
	return seconds
}

// stripCommBrackets turns a kernel-thread comm like "[kworker]" into "kworker"
// for naming only. Classification patterns are unaffected (they run on the
// full command), and unmatched kernel threads fall through to other, which
// is never disposable (lib/relieve.ts).
func stripCommBrackets(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && s[0] == '[' && s[len(s)-1] == ']' {
		return s[1 : len(s)-1]
	}
	return s
}

func enrichRow(row ProcessRow, protectedPorts map[int]bool, exempt []string) ProcessRow {
	row.DisposableKind = disposableKinds[row.Kind]
	row.Protected = !row.DisposableKind
	if !row.DisposableKind {
		// Mirrors lib/relieve.ts authorize() first refusal.
		r := string(row.Kind) + " processes are never terminated"
		row.Refusal = &r
		return row
	}
	// Further authorize() refusals that need no live re-check, at plan time.
	// Order mirrors authorize(): protected thread, then protected port, then
	// (per-pid) exempt patterns. Age and ownership checks are deliberately not
	// applied here; they belong to the shim live re-check. See report gaps.
	if row.Port != nil && protectedPorts[*row.Port] {
		r := ":" + strconv.Itoa(*row.Port) + " is a protected port"
		row.Refusal = &r
		row.Protected = true
		return row
	}
	for _, pat := range exempt {
		if pat != "" && strings.Contains(row.Command, pat) {
			r := "matches exempt pattern \"" + pat + "\""
			row.Refusal = &r
			row.Protected = true
			return row
		}
	}
	return row
}

// --- ps stdin parsing ---
//
// Primary format (per spike brief): `ps -eo pid,ppid,rss,comm,args`
// Header line (non-numeric pid) is skipped. RSS is KiB, as ps prints it.
// name is taken from the comm column (kernel argv0 basename, brackets
// stripped) rather than lib/procs.ts processName heuristic: comm is
// authoritative on Linux and makes the anchored system/interpreter checks
// in classify() work for lines like "bash script.sh" where the TS
// processName heuristic would yield "bash script.sh" and miss. That is the
// stricter, safer reading; noted in the report.
//
// Bonus compat format: the TS plugin's own readProcesses() output
// `ps -axo pid=,ppid=,rss=,etime=,pcpu=,user=,command=` (lib/procs.ts L171).
// Detected per line by an etime-shaped 4th field plus numeric 5th field.

var etimeShape = regexp.MustCompile(`^\d+(-\d+)?(:\d{1,2}){1,2}$`)

func parsePsLine(line string) (ProcessRow, bool) {
	fields := strings.Fields(line)
	if len(fields) < 4 {
		return ProcessRow{}, false
	}
	pid, err := strconv.Atoi(fields[0])
	if err != nil {
		return ProcessRow{}, false // header or junk
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return ProcessRow{}, false
	}
	rssKiB, err := strconv.ParseInt(fields[2], 10, 64)
	if err != nil {
		return ProcessRow{}, false
	}
	rest := fields[3:]
	var row ProcessRow
	row.PID = pid
	row.PPID = ppid
	row.RSSBytes = rssKiB * 1024

	if len(rest) >= 4 && etimeShape.MatchString(rest[0]) {
		if cpu, err := strconv.ParseFloat(rest[1], 64); err == nil {
			// Extended TS format: etime pcpu user command...
			row.AgeSeconds = parseEtime(rest[0])
			row.CPUPercent = cpu
			row.User = rest[2]
			row.Command = strings.Join(rest[3:], " ")
			row.Name = processName(row.Command)
			row.Kind = classifyKind(row.Command, row.Name)
			row.ThreadID = parseThreadID(row.Command)
			row.Port = parsePort(row.Command)
			return row, true
		}
	}
	// Primary format: comm args...
	comm := rest[0]
	args := strings.Join(rest[1:], " ")
	command := args
	if command == "" {
		command = comm
	}
	row.Command = command
	row.Name = stripCommBrackets(comm)
	row.Kind = classifyKind(command, row.Name)
	row.ThreadID = parseThreadID(command)
	row.Port = parsePort(command)
	return row, true
}

func parsePs(r io.Reader) ([]ProcessRow, error) {
	var rows []ProcessRow
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 10*1024*1024)
	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		if row, ok := parsePsLine(line); ok {
			rows = append(rows, row)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return rows, nil
}

// --- Phase 4: instantaneous CPU + container/deleted-exe correlation ---

// procTicksPerSec matches the tick rate the lifetime CPU calculation in
// readOneProc has always used (USER_HZ is 100 on linux/amd64/arm64; the
// Go stdlib exposes no sysconf(_SC_CLK_TCK), so instant and lifetime
// share this one constant rather than inventing a second derivation).
const procTicksPerSec = 100.0

// instantCpuWindow is the bounded extra latency one live classify spawn
// pays for a real instantaneous reading: a 250 ms sleep between two
// stat-only /proc snapshots, inside this one invocation.
const instantCpuWindow = 250 * time.Millisecond

// instantCpuSleep is a var so tests can shrink the window.
var instantCpuSleep = time.Sleep

var (
	dockerSlashContainerRe = regexp.MustCompile(`docker[/-]([0-9a-f]{64})`)
	dockerScopeContainerRe = regexp.MustCompile(`docker-([0-9a-f]{64})\.scope`)
)

// parseContainerIDShort returns the first 12 hex chars of the first
// docker container id found in /proc/<pid>/cgroup text, trying the
// systemd scope form and the docker[/-] form per line. Pure.
func parseContainerIDShort(cgroupText string) *string {
	for _, line := range strings.Split(cgroupText, "\n") {
		for _, re := range []*regexp.Regexp{dockerScopeContainerRe, dockerSlashContainerRe} {
			if m := re.FindStringSubmatch(line); m != nil && len(m[1]) >= 12 {
				short := m[1][:12]
				return &short
			}
		}
	}
	return nil
}

// isDeletedExeTarget reports whether an exe symlink target carries the
// kernel's " (deleted)" suffix (binary unlinked while running). Pure.
func isDeletedExeTarget(target string) bool {
	return strings.HasSuffix(target, " (deleted)")
}

// parseProcTicks extracts utime+stime (fields 14/15) from /proc stat text.
func parseProcTicks(statStr string) (int64, bool) {
	closeIdx := strings.LastIndex(statStr, ")")
	if closeIdx < 0 {
		return 0, false
	}
	tail := strings.Fields(statStr[closeIdx+1:])
	if len(tail) <= 12 {
		return 0, false
	}
	utime, err1 := strconv.ParseInt(tail[11], 10, 64)
	stime, err2 := strconv.ParseInt(tail[12], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, false
	}
	return utime + stime, true
}

// instantCpuPercentFromTicks is the pure instant math: percent of one
// core over elapsedSeconds. Nil for a non-positive window or a backwards
// tick delta (pid reuse); 0 is a real reading for an idle process.
func instantCpuPercentFromTicks(prevTicks, curTicks int64, elapsedSeconds float64) *float64 {
	if elapsedSeconds <= 0 || procTicksPerSec <= 0 {
		return nil
	}
	delta := curTicks - prevTicks
	if delta < 0 {
		return nil
	}
	v := 100 * float64(delta) / (elapsedSeconds * procTicksPerSec)
	v = float64(int64(v*100+0.5)) / 100
	return &v
}

// computeInstantCpuPids maps pids present in both snapshots to their
// instant percent. Pids missing from either pass are absent (nil at
// the row level), never filled with the lifetime value.
func computeInstantCpuPids(first, second map[int]int64, elapsedSeconds float64) map[int]*float64 {
	out := make(map[int]*float64, len(first))
	for pid, prevTicks := range first {
		curTicks, ok := second[pid]
		if !ok {
			continue
		}
		if v := instantCpuPercentFromTicks(prevTicks, curTicks, elapsedSeconds); v != nil {
			out[pid] = v
		}
	}
	return out
}

// snapshotProcTicks reads utime+stime for every numeric pid under root.
// It returns the ticks plus the scan midpoint time, so elapsed between
// two scans is midpoint-to-midpoint rather than start-to-start.
func snapshotProcTicks(root string) (map[int]int64, time.Time) {
	start := time.Now()
	ticks := map[int]int64{}
	entries, err := os.ReadDir(root)
	if err != nil {
		return ticks, start
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, e.Name(), "stat"))
		if err != nil {
			continue
		}
		if v, ok := parseProcTicks(string(data)); ok {
			ticks[pid] = v
		}
	}
	return ticks, start.Add(time.Since(start) / 2)
}

// --- live /proc reading (Linux only, read-only) ---

func readLiveProc(root string) ([]ProcessRow, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	// Phase 4 instant CPU: stat-only snapshot, bounded 250 ms window,
	// second stat-only snapshot. Elapsed is midpoint-to-midpoint. Any
	// failure here leaves instant nil per row (absent from the map),
	// never a fabricated lifetime value.
	firstTicks, firstMid := snapshotProcTicks(root)
	instantCpuSleep(instantCpuWindow)
	secondTicks, secondMid := snapshotProcTicks(root)
	elapsedSeconds := secondMid.Sub(firstMid).Seconds()
	instants := computeInstantCpuPids(firstTicks, secondTicks, elapsedSeconds)

	pageSize := int64(os.Getpagesize())
	uptime := readUptime(filepath.Join(root, "uptime"))
	userCache := map[string]string{}
	var rows []ProcessRow
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		dir := filepath.Join(root, e.Name())
		row, ok := readOneProc(dir, pid, pageSize, uptime, userCache)
		if ok {
			if v, has := instants[pid]; has {
				row.InstantCPUPercent = v
			}
			rows = append(rows, row)
		}
	}
	return rows, nil
}

func lookupUser(uid string, cache map[string]string) string {
	if uid == "" {
		return ""
	}
	if name, ok := cache[uid]; ok {
		return name
	}
	name := uid
	if u, err := user.LookupId(uid); err == nil && u.Username != "" {
		name = u.Username
	}
	cache[uid] = name
	return name
}

func readUptime(path string) float64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	f := strings.Fields(string(data))
	if len(f) < 1 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return v
}

func readOneProc(dir string, pid int, pageSize int64, uptime float64, userCache map[string]string) (ProcessRow, bool) {
	// ppid and starttime from stat. comm in parentheses may contain spaces or
	// parens, so fields are taken after the LAST ')'.
	statData, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return ProcessRow{}, false
	}
	statStr := string(statData)
	closeIdx := strings.LastIndex(statStr, ")")
	if closeIdx < 0 {
		return ProcessRow{}, false
	}
	tail := strings.Fields(statStr[closeIdx+1:])
	// tail[0]=state(field3), tail[1]=ppid(field4), tail[19]=starttime(field22)
	if len(tail) < 20 {
		return ProcessRow{}, false
	}
	ppid, err := strconv.Atoi(tail[1])
	if err != nil {
		return ProcessRow{}, false
	}
	startTicks, _ := strconv.ParseInt(tail[19], 10, 64)
	age := float64(0)
	if uptime > 0 {
		// USER_HZ is 100 on linux/amd64; age is approximate by design.
		age = uptime - float64(startTicks)/procTicksPerSec
		if age < 0 {
			age = 0
		}
		age = float64(int64(age*100+0.5)) / 100
	}
	// Lifetime-average CPU percent, the same quantity ps pcpu reports:
	// (utime+stime in ticks, fields 14/15 -> tail[11], tail[12]) over age.
	cpuPercent := float64(0)
	if age > 0 && len(tail) > 12 {
		utime, _ := strconv.ParseInt(tail[11], 10, 64)
		stime, _ := strconv.ParseInt(tail[12], 10, 64)
		cpuPercent = (float64(utime+stime) / procTicksPerSec) / age * 100
		cpuPercent = float64(int64(cpuPercent*100+0.5)) / 100
	}

	// RSS from statm (resident pages, field 2).
	var rssBytes int64
	if statmData, err := os.ReadFile(filepath.Join(dir, "statm")); err == nil {
		f := strings.Fields(string(statmData))
		if len(f) >= 2 {
			if pages, err := strconv.ParseInt(f[1], 10, 64); err == nil {
				rssBytes = pages * pageSize
			}
		}
	}

	commRaw := ""
	if commData, err := os.ReadFile(filepath.Join(dir, "comm")); err == nil {
		commRaw = strings.TrimRight(string(commData), "\n")
	}
	command := ""
	argv0 := ""
	if cmdData, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil && len(cmdData) > 0 {
		// Capture argv0 before NULs become spaces: on Linux comm is often a
		// thread name (node reports "MainThread"), so argv0 basename is the
		// accurate name. The space-joined command is what classify patterns
		// match, mirroring ps joining argv with spaces in lib/procs.ts.
		if parts := strings.Split(string(cmdData), "\x00"); len(parts) > 0 {
			argv0 = parts[0]
		}
		command = strings.TrimRight(strings.ReplaceAll(string(cmdData), "\x00", " "), " ")
	}
	if command == "" {
		if strings.HasPrefix(commRaw, "[") {
			command = commRaw
		} else if commRaw != "" {
			command = commRaw
		} else {
			command = "[" + strconv.Itoa(pid) + "]"
		}
	}
	name := ""
	if argv0 != "" {
		name = nameFromArgv0(argv0)
	}
	if name == "" {
		name = stripCommBrackets(commRaw)
	}
	if name == "" {
		name = processName(command)
	}
	uid := ""
	if statusData, err := os.ReadFile(filepath.Join(dir, "status")); err == nil {
		for _, line := range strings.Split(string(statusData), "\n") {
			if strings.HasPrefix(line, "Uid:") {
				f := strings.Fields(line)
				if len(f) >= 2 {
					uid = f[1]
				}
				break
			}
		}
	}
	row := ProcessRow{
		PID:        pid,
		PPID:       ppid,
		RSSBytes:   rssBytes,
		AgeSeconds: age,
		CPUPercent: cpuPercent,
		User:       lookupUser(uid, userCache),
		Command:    command,
		Name:       name,
	}
	row.Kind = classifyKind(command, name)
	row.ThreadID = parseThreadID(command)
	row.Port = parsePort(command)
	// Phase 4 correlation (Linux live only, best-effort reads): container
	// id from cgroup, deleted-exe flag from the exe symlink target.
	if cgroupData, err := os.ReadFile(filepath.Join(dir, "cgroup")); err == nil {
		row.ContainerIDShort = parseContainerIDShort(string(cgroupData))
	}
	if exeTarget, err := os.Readlink(filepath.Join(dir, "exe")); err == nil {
		row.DeletedExe = isDeletedExeTarget(exeTarget)
	}
	return row, true
}

// sortByRSSDesc sorts by RSS descending with pid ascending as a deterministic
// tie-break (TS consumers sort by bytes only; ties are unspecified there).
func sortByRSSDesc(rows []ProcessRow) {
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].RSSBytes != rows[j].RSSBytes {
			return rows[i].RSSBytes > rows[j].RSSBytes
		}
		return rows[i].PID < rows[j].PID
	})
}

type KindTotal struct {
	Kind  ProcessKind `json:"kind"`
	Bytes int64       `json:"bytes"`
	Count int         `json:"count"`
}

// totalsByKind mirrors lib/procs.ts totalsByKind, but summed over parsed
// processes rather than grouped consumers (grouping is a noted parity gap).
func totalsByKind(rows []ProcessRow) []KindTotal {
	m := map[ProcessKind]*KindTotal{}
	for _, r := range rows {
		t, ok := m[r.Kind]
		if !ok {
			t = &KindTotal{Kind: r.Kind}
			m[r.Kind] = t
		}
		t.Bytes += r.RSSBytes
		t.Count++
	}
	out := make([]KindTotal, 0, len(m))
	for _, t := range m {
		out = append(out, *t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Bytes > out[j].Bytes })
	return out
}
