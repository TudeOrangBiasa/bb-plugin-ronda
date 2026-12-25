package main

// Ronda read-only core (mechanism A: per-call Go binary, exits when
// done, low RSS). Read-only only: no process is ever acted on, and nothing
// is written outside stdout. Mirrors lib/policy.ts,
// lib/pressure.ts, lib/memory.ts and lib/procs.ts classification/sample rules.

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "sample":
		err = runSample(os.Args[2:])
	case "classify":
		err = runClassify(os.Args[2:])
	case "group":
		err = runGroup(os.Args[2:])
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: ronda-core <sample|classify|group> [flags]")
	fmt.Fprintln(os.Stderr, "  sample   read /proc/meminfo totals (linux) or vm_stat+sysctl (darwin; --vmstat-file/--sysctl-file fixtures force darwin parsing on any GOOS), print pressure tier JSON")
	fmt.Fprintln(os.Stderr, "  classify read ps stdin (--stdin/--file) or live (/proc on linux, /bin/ps -eo pid,ppid,rss,comm,args on darwin), print processes by RSS; --group (live only) also attributes by path from a stdin {titles,paths} catalog and prints rows+consumers/threads/byKind")
	fmt.Fprintln(os.Stderr, "  group    read {rows,titles,minBytes} JSON on stdin, print consumers/threads/byKind")
}

type stringList []string

func (s *stringList) String() string { return strings.Join(*s, ",") }

func (s *stringList) Set(v string) error {
	*s = append(*s, v)
	return nil
}

type sampleOutput struct {
	MemorySample
	Level             PressureLevel `json:"level"`
	Reason            string        `json:"reason"`
	Signals           []Signal      `json:"signals"`
	Thresholds        Thresholds    `json:"thresholds"`
	UsedFraction      float64       `json:"usedFraction"`
	CadenceMs         int64         `json:"cadenceMs"`
	SampleSeconds     int           `json:"sampleSeconds"`
	NeedsProcessTable bool          `json:"needsProcessTable"`
	LoadAvg           *LoadAvg      `json:"loadavg"`
	// Darwin-only rate-cursor fields (nil on linux, so linux output is
	// byte-identical to before). A stateless per-call shim needs the raw
	// counters to advance its own cursor between calls.
	SwapInPages  *int64 `json:"swapInPages,omitempty"`
	SwapOutPages *int64 `json:"swapOutPages,omitempty"`
	PageSize     *int64 `json:"pageSize,omitempty"`
}

func runSample(args []string) error {
	fs := flag.NewFlagSet("sample", flag.ContinueOnError)
	meminfoPath := fs.String("meminfo", "/proc/meminfo", "path to meminfo")
	vmstatPath := fs.String("vmstat", "/proc/vmstat", "path to vmstat (swap counters)")
	loadavgPath := fs.String("loadavg", "/proc/loadavg", "path to loadavg")
	// Darwin fixture overrides: naming either file forces the darwin
	// vm_stat/sysctl parser on any GOOS (the unread one is exec'd on
	// darwin, and must also be given off-darwin). Tests use both.
	vmstatFile := fs.String("vmstat-file", "", "darwin vm_stat text file (forces darwin sampling)")
	sysctlFile := fs.String("sysctl-file", "", "darwin sysctl -n hw.memsize/vm.swapusage/pressure 3-line file (forces darwin sampling)")
	sampleSeconds := fs.Int("sample-seconds", 10, "configured sample interval in seconds (TS default 10)")
	// Optional previous swap cursor so a shim that persists the cursor can get
	// a real swap rate. Without these, rates are 0, exactly like a TS first sample.
	prevSwapIn := fs.Int64("prev-swapin-pages", -1, "previous pswpin pages (-1 = none)")
	prevSwapOut := fs.Int64("prev-swapout-pages", -1, "previous pswapout pages (-1 = none)")
	prevElapsedMs := fs.Int64("prev-elapsed-ms", 0, "elapsed ms since previous swap counters")
	// Optional previous CPU counters (linux delta path, cpu.go): eight
	// space-separated /proc/stat counters plus an elapsed window. The
	// window falls back to --prev-elapsed-ms when --prev-cpu-elapsed-ms
	// is unset, so a shim can reuse the swap triple. Darwin ignores both.
	prevCpu := fs.String("prev-cpu", "", "previous cpu counters: \"user nice system idle iowait irq softirq steal\"")
	prevCpuElapsedMs := fs.Int64("prev-cpu-elapsed-ms", 0, "elapsed ms since previous cpu counters (falls back to --prev-elapsed-ms)")
	statPath := fs.String("stat", "/proc/stat", "path to stat (aggregate cpu line)")
	// Darwin cpu fixtures: --top-file text is parsed for the second CPU
	// usage line; --darwin-loadavg-file / --darwin-cores-file mirror
	// `sysctl -n vm.loadavg` / `sysctl -n hw.logicalcpu` output.
	pmsetFile := fs.String("pmset-file", "", "darwin `pmset -g therm` text file (temp/thermal)")
	hwmonRoot := fs.String("hwmon-root", "/sys/class/hwmon", "hwmon root for linux temperature sensors")
	sysCpuRoot := fs.String("sys-cpu-root", "/sys/devices/system/cpu", "sys cpu root for linux avg freq (cpufreq)")
	cpuinfoPath := fs.String("cpuinfo", "/proc/cpuinfo", "cpuinfo path for linux avg freq fallback")
	drmRoot := fs.String("drm-root", defaultDrmRoot, "drm root for linux gpu/vcn busy percents")
	netDevPath := fs.String("net-dev", "/proc/net/dev", "path to net dev (linux io counters)")
	diskstatsPath := fs.String("diskstats", "/proc/diskstats", "path to diskstats (linux io counters)")
	topFile := fs.String("top-file", "", "darwin `top -l 2 -s 1 -n 0` text file (cpu percents)")
	darwinLoadavgFile := fs.String("darwin-loadavg-file", "", "darwin vm.loadavg text file: \"{ 1.23 4.56 7.89 }\"")
	darwinCoresFile := fs.String("darwin-cores-file", "", "darwin hw.logicalcpu text file")
	// Optional threshold overrides; defaults mirror pressure.ts DEFAULT_THRESHOLDS.
	watchPct := fs.Float64("watch-percent", 75, "watch percent")
	warnPct := fs.Float64("warn-percent", 85, "warn percent")
	critPct := fs.Float64("critical-percent", 92, "critical percent")
	minHeadGb := fs.Float64("min-headroom-gb", 3, "minimum headroom GB")
	swapRateMb := fs.Float64("swap-rate-mb-per-min", 200, "swap rate MB/min warn limit")
	if err := fs.Parse(args); err != nil {
		return err
	}
	// Clamp sampleSeconds like server.ts readConfig (min 5, max 300) applied at read time.
	ss := *sampleSeconds
	if ss < 5 {
		ss = 5
	}
	if ss > 300 {
		ss = 300
	}

	thresholds := Thresholds{
		WatchPercent: *watchPct, WarnPercent: *warnPct, CriticalPercent: *critPct,
		MinHeadroomGb: *minHeadGb, SwapRateMbPerMin: *swapRateMb,
	}

	var prev *swapCursor
	if *prevSwapIn >= 0 {
		prev = &swapCursor{swapInPages: *prevSwapIn, swapOutPages: *prevSwapOut, pageSize: 4096, atMs: 0}
	}
	useDarwin := runtime.GOOS == "darwin" || *vmstatFile != "" || *sysctlFile != ""
	// CPU cursor (linux only; darwin ignores prevCpu entirely).
	var prevCpuCounters *CpuCounters
	if *prevCpu != "" {
		if parsed, ok := parsePrevCpu(*prevCpu); ok {
			prevCpuCounters = parsed
		}
	}
	cpuElapsedMs := *prevCpuElapsedMs
	if cpuElapsedMs <= 0 {
		cpuElapsedMs = *prevElapsedMs
	}
	liveDarwin := runtime.GOOS == "darwin" && *vmstatFile == "" && *sysctlFile == ""
	var sample MemorySample
	var darwinCursor *swapCursor
	if useDarwin {
		vmStatText, sysctlText, derr := readDarwinSampleInputs(*vmstatFile, *sysctlFile)
		if derr != nil {
			return derr
		}
		// Page size for the previous cursor is informational only; rates
		// use the current vm_stat page size, as in TS sampleDarwin.
		var s MemorySample
		var cur swapCursor
		s, cur = buildSampleDarwin(vmStatText, sysctlText, prev, *prevElapsedMs, time.Now().UnixMilli())
		sample = s
		darwinCursor = &cur
		// CPU on darwin: fixture texts when named, live tools only on a
		// real darwin host (never exec top in fixture mode). `top -l 2`
		// costs about 1s; see cpu.go. Failures degrade to null percents.
		topText := ""
		if *topFile != "" {
			if b, rerr := os.ReadFile(*topFile); rerr == nil {
				topText = string(b)
			}
		} else if liveDarwin {
			topText = execDarwinTool("/usr/bin/top", 6*time.Second, "-l", "2", "-s", "1", "-n", "0")
		}
		loadText := ""
		if *darwinLoadavgFile != "" {
			if b, rerr := os.ReadFile(*darwinLoadavgFile); rerr == nil {
				loadText = string(b)
			}
		} else if liveDarwin {
			loadText = execDarwinTool("/usr/sbin/sysctl", 5*time.Second, "-n", "vm.loadavg")
		}
		coresText := ""
		if *darwinCoresFile != "" {
			if b, rerr := os.ReadFile(*darwinCoresFile); rerr == nil {
				coresText = string(b)
			}
		} else if liveDarwin {
			coresText = execDarwinTool("/usr/sbin/sysctl", 5*time.Second, "-n", "hw.logicalcpu")
		}
		sample.Cpu = buildDarwinCpu(topText, loadText, coresText)
		pmsetText := ""
		if *pmsetFile != "" {
			if b, rerr := os.ReadFile(*pmsetFile); rerr == nil {
				pmsetText = string(b)
			}
		} else if liveDarwin {
			pmsetText = execDarwinTool("/usr/bin/pmset", 5*time.Second, "-g", "therm")
		}
		t := parsePmsetTherm(pmsetText)
		sample.Temp = &t
	} else {
		data, err := os.ReadFile(*meminfoPath)
		if err != nil {
			return err
		}
		info := parseMeminfo(string(data))
		var curIn, curOut int64
		if vmData, err := os.ReadFile(*vmstatPath); err == nil {
			curIn, curOut = parseVmstatSwap(string(vmData))
		}
		// buildSampleLinux computes elapsed as now-prev.atMs; instead pass prev
		// pinned so elapsed equals --prev-elapsed-ms exactly.
		sample = buildSampleLinux(info, curIn, curOut, prev)
		if prev != nil && *prevElapsedMs > 0 {
			// Recompute rates with the shim-supplied elapsed window (rate rule in
			// memory.ts rate(): backwards counter or no elapsed -> 0).
			sample.SwapInRate = rateBytesPerSec(curIn, *prevSwapIn, *prevElapsedMs, 4096)
			sample.SwapOutRate = rateBytesPerSec(curOut, *prevSwapOut, *prevElapsedMs, 4096)
		}
		// CPU counters now; loadavg (read below) mirrors into cpu loads.
		var curCpu *CpuCounters
		if statData, serr := os.ReadFile(*statPath); serr == nil {
			if parsed, ok := parseProcStatCpu(string(statData)); ok {
				curCpu = parsed
			}
		}
		sample.Cpu = buildLinuxCpu(curCpu, prevCpuCounters, cpuElapsedMs, nil, runtime.NumCPU())
		// Phase 4 host extras (Linux only): mean cpu freq and statfs
		// disks. Both are best-effort: failures degrade to null/absent.
		sample.Cpu.AvgFreqMHz = readAvgFreqMHz(*sysCpuRoot, *cpuinfoPath)
		sample.Disks = readDisks(defaultDiskPaths)
		// Phase 5 IO counters (Linux only): cumulative totals; the TS
		// store derives rates from successive samples.
		sample.Io = readIoCounters(*netDevPath, *diskstatsPath)
		// Busy percents fill on Linux even when no hwmon sensor exists;
		// darwin paths never set them (absent in JSON via omitempty).
		t := withDrmBusy(readHwmonTemp(*hwmonRoot), *drmRoot)
		sample.Temp = &t
	}
	pressure := evaluatePressure(sample, thresholds)
	var load *LoadAvg
	if !useDarwin {
		if loadData, err := os.ReadFile(*loadavgPath); err == nil {
			load = parseLoadavg(string(loadData))
		}
		if load != nil && sample.Cpu != nil {
			// loadavg object stays as-is; cpu.load1/5/15 mirror it.
			sample.Cpu.Load1, sample.Cpu.Load5, sample.Cpu.Load15 =
				rawFloatPtr(load.Load1), rawFloatPtr(load.Load5), rawFloatPtr(load.Load15)
		}
	}
	out := sampleOutput{
		MemorySample:      sample,
		Level:             pressure.Level,
		Reason:            pressure.Reason,
		Signals:           pressure.Signals,
		Thresholds:        thresholds,
		UsedFraction:      pressure.UsedFraction,
		CadenceMs:         cadenceMs(ss, pressure.Level),
		SampleSeconds:     ss,
		NeedsProcessTable: needsProcessTable(pressure.Level),
		LoadAvg:           load,
	}
	if darwinCursor != nil {
		inP, outP, ps := darwinCursor.swapInPages, darwinCursor.swapOutPages, darwinCursor.pageSize
		out.SwapInPages = &inP
		out.SwapOutPages = &outP
		out.PageSize = &ps
	}
	return json.NewEncoder(os.Stdout).Encode(out)
}

type classifyOutput struct {
	Source        string       `json:"source"`
	Count         int          `json:"count"`
	TotalRSSBytes int64        `json:"totalRssBytes"`
	Processes     []ProcessRow `json:"processes"`
	ByKind        []KindTotal  `json:"byKind"`
	ByKindScope   string       `json:"byKindScope"`
}

func runClassify(args []string) error {
	fs := flag.NewFlagSet("classify", flag.ContinueOnError)
	useStdin := fs.Bool("stdin", false, "read ps output from stdin (pid ppid rss comm args per line)")
	filePath := fs.String("file", "", "read ps output from this file instead of stdin")
	procRoot := fs.String("proc-root", "/proc", "proc root for live mode")
	topN := fs.Int("top", 20, "keep top N processes by RSS after sorting (0 = all)")
	groupLive := fs.Bool("group", false, "live mode only: attribute by path and group in this spawn, reading a {titles,paths} JSON catalog from stdin")
	minRSS := fs.Int64("min-rss-bytes", 0, "drop processes below this RSS before sorting")
	protectedPortsText := fs.String("protected-ports", "", "protected ports text, e.g. \"3000,8080-8090\" (policy.ts parsePorts)")
	var exemptList stringList
	fs.Var(&exemptList, "exempt-pattern", "substring that exempts a process (repeatable; authorize() exempt check)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	procRootExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "proc-root" {
			procRootExplicit = true
		}
	})
	if procRootExplicit && runtime.GOOS == "darwin" {
		return fmt.Errorf("live /proc mode is linux-only; on darwin classify reads processes via /bin/ps")
	}
	if *groupLive && (*useStdin || *filePath != "") {
		return fmt.Errorf("--group is live-only: it cannot be combined with --stdin or --file (use the group subcommand for ps-mode grouping)")
	}
	if *useStdin && *filePath != "" {
		return fmt.Errorf("--stdin and --file are mutually exclusive")
	}

	var rows []ProcessRow
	source := "live"
	var err error
	switch {
	case *filePath != "":
		source = "file:" + *filePath
		f, ferr := os.Open(*filePath)
		if ferr != nil {
			return ferr
		}
		defer f.Close()
		rows, err = parsePs(f)
		if err != nil {
			return err
		}
	case *useStdin:
		source = "stdin"
		rows, err = parsePs(os.Stdin)
		if err != nil {
			return err
		}
	default:
		if runtime.GOOS == "darwin" {
			rows, err = readLiveDarwinPs()
		} else {
			rows, err = readLiveProc(*procRoot)
		}
		if err != nil {
			return err
		}
	}

	ports := parsePorts(*protectedPortsText)
	for i := range rows {
		rows[i] = enrichRow(rows[i], ports, exemptList)
	}

	if *groupLive {
		// Live-only is enforced above, so rows here are the live /proc read
		// and stdin is free for the {titles, paths} catalog. Attribution and
		// grouping run in this same spawn; see livegroup.go.
		cfg, err := readLiveGroupConfig(os.Stdin)
		if err != nil {
			return err
		}
		out := computeLiveGroup(rows, cfg, *minRSS, *topN)
		return json.NewEncoder(os.Stdout).Encode(out)
	}

	var total int64
	for _, r := range rows {
		total += r.RSSBytes
	}
	kindTotals := totalsByKind(rows)

	filtered := make([]ProcessRow, 0, len(rows))
	for _, r := range rows {
		if r.RSSBytes >= *minRSS {
			filtered = append(filtered, r)
		}
	}
	sortByRSSDesc(filtered)
	if *topN > 0 && len(filtered) > *topN {
		filtered = filtered[:*topN]
	}
	if filtered == nil {
		filtered = []ProcessRow{}
	}
	// Count is the number of parsed rows before top/min filtering, so a shim
	// can tell truncation from a small table. byKind is over all parsed rows.
	out := classifyOutput{
		Source:        source,
		Count:         len(rows),
		TotalRSSBytes: total,
		Processes:     filtered,
		ByKind:        kindTotals,
		ByKindScope:   "all-parsed",
	}
	return json.NewEncoder(os.Stdout).Encode(out)
}
