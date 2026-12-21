package main

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// MemorySample mirrors lib/contract.ts memorySampleSchema fields used on Linux.
// Source rule: lib/memory.ts sampleLinux (lines 182-240).
type MemorySample struct {
	AtMs             int64   `json:"atMs"`
	TotalBytes       int64   `json:"totalBytes"`
	FreeBytes        int64   `json:"freeBytes"`
	AppBytes         int64   `json:"appBytes"`
	WiredBytes       int64   `json:"wiredBytes"`
	CompressedBytes  int64   `json:"compressedBytes"`
	CachedFileBytes  int64   `json:"cachedFileBytes"`
	PurgeableBytes   int64   `json:"purgeableBytes"`
	HeadroomBytes    int64   `json:"headroomBytes"`
	UsedBytes        int64   `json:"usedBytes"`
	SwapTotalBytes   int64   `json:"swapTotalBytes"`
	SwapUsedBytes    int64   `json:"swapUsedBytes"`
	SwapInRate       float64 `json:"swapInRate"`  // bytes/sec, 0 on a stateless first sample
	SwapOutRate      float64 `json:"swapOutRate"` // bytes/sec
	CompressionRatio float64 `json:"compressionRatio"`
	KernelPressure   *string `json:"kernelPressure"` // always null on Linux, as in sampleLinux
	// AvailableBytes is an alias for HeadroomBytes (MemAvailable) for shim convenience.
	AvailableBytes int64 `json:"availableBytes"`
	// Cpu is set by the sample command (cpu.go); additive, omitempty so
	// the pure memory builders keep their previous JSON shape in tests.
	Cpu *CpuSample `json:"cpu,omitempty"`
	// Temp is set by the sample command (temp.go); additive, omitempty so
	// the pure memory builders keep their previous JSON shape in tests.
	Temp *TempSample `json:"temp,omitempty"`
	// Disks is set by the Linux sample command (disk.go, statfs);
	// additive, omitempty so darwin output is unchanged.
	Disks []DiskSample `json:"disks,omitempty"`
	// Io is set by the Linux sample command (io.go, /proc counters);
	// additive, omitempty so darwin output is unchanged.
	Io *IoCounters `json:"io,omitempty"`
}

// parseMeminfo mirrors lib/memory.ts parseMeminfo: "Key: N kB" -> bytes (N*1024), keys lowercased.
func parseMeminfo(text string) map[string]int64 {
	out := map[string]int64{}
	for _, line := range strings.Split(text, "\n") {
		colon := strings.Index(line, ":")
		if colon < 0 {
			continue
		}
		rest := strings.TrimSpace(line[colon+1:])
		fields := strings.Fields(rest)
		if len(fields) < 2 || fields[1] != "kB" {
			continue
		}
		n, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil {
			continue
		}
		out[strings.ToLower(strings.TrimSpace(line[:colon]))] = n * 1024
	}
	return out
}

func memGet(info map[string]int64, key string) int64 { return info[key] }

// swapCountersLinux reads pswpin/pswpout (pages) from /proc/vmstat text.
// Mirrors the counter choice in lib/memory.ts sampleLinux (pswpin/pswpout, pageSize 4096).
func parseVmstatSwap(text string) (inPages, outPages int64) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue
		}
		v, err := strconv.ParseInt(f[1], 10, 64)
		if err != nil {
			continue
		}
		switch f[0] {
		case "pswpin":
			inPages = v
		case "pswpout":
			outPages = v
		}
	}
	return inPages, outPages
}

// rateBytesPerSec mirrors lib/memory.ts rate(): backwards counter or no elapsed
// time reports 0 rather than a fabricated spike.
func rateBytesPerSec(current, previous int64, elapsedMs int64, pageSize int64) float64 {
	if elapsedMs <= 0 || current < previous {
		return 0
	}
	return float64(current-previous) * float64(pageSize) / (float64(elapsedMs) / 1000.0)
}

type swapCursor struct {
	swapInPages  int64
	swapOutPages int64
	pageSize     int64
	atMs         int64
}

// buildSampleLinux mirrors lib/memory.ts sampleLinux field-for-field:
//
//	total=MemTotal, free=MemFree, cachedFile=Cached+Buffers,
//	headroom=MemAvailable if present else free+cachedFile,
//	used=max(0,total-free-cachedFile), swapUsed=max(0,SwapTotal-SwapFree),
//	compressed=Zswap, wired=SunReclaim, purgeable=0, app=max(0,used-compressed),
//	compressionRatio=1, kernelPressure=null. Rates are 0 when previous is nil,
//	exactly as sampleLinux does for a first sample.
func buildSampleLinux(info map[string]int64, curIn, curOut int64, prev *swapCursor) MemorySample {
	now := time.Now()
	total := memGet(info, "memtotal")
	freeB := memGet(info, "memfree")
	cachedFile := memGet(info, "cached") + memGet(info, "buffers")
	swapTotal := memGet(info, "swaptotal")
	swapUsed := swapTotal - memGet(info, "swapfree")
	if swapUsed < 0 {
		swapUsed = 0
	}
	headroom, hasAvail := info["memavailable"]
	if !hasAvail {
		headroom = freeB + cachedFile
	}
	used := total - freeB - cachedFile
	if used < 0 {
		used = 0
	}
	compressed := memGet(info, "zswap")
	app := used - compressed
	if app < 0 {
		app = 0
	}
	cursor := swapCursor{swapInPages: curIn, swapOutPages: curOut, pageSize: 4096, atMs: now.UnixMilli()}
	var inRate, outRate float64
	if prev != nil {
		elapsed := cursor.atMs - prev.atMs
		inRate = rateBytesPerSec(cursor.swapInPages, prev.swapInPages, elapsed, 4096)
		outRate = rateBytesPerSec(cursor.swapOutPages, prev.swapOutPages, elapsed, 4096)
	}
	return MemorySample{
		AtMs:             cursor.atMs,
		TotalBytes:       total,
		FreeBytes:        freeB,
		AppBytes:         app,
		WiredBytes:       memGet(info, "sunreclaim"),
		CompressedBytes:  compressed,
		CachedFileBytes:  cachedFile,
		PurgeableBytes:   0,
		HeadroomBytes:    headroom,
		AvailableBytes:   headroom,
		UsedBytes:        used,
		SwapTotalBytes:   swapTotal,
		SwapUsedBytes:    swapUsed,
		SwapInRate:       inRate,
		SwapOutRate:      outRate,
		CompressionRatio: 1,
		KernelPressure:   nil,
	}
}

func sampleLinuxFromFiles(meminfoPath, vmstatPath string, prev *swapCursor) (MemorySample, error) {
	data, err := os.ReadFile(meminfoPath)
	if err != nil {
		return MemorySample{}, err
	}
	info := parseMeminfo(string(data))
	var curIn, curOut int64
	if vmData, err := os.ReadFile(vmstatPath); err == nil {
		curIn, curOut = parseVmstatSwap(string(vmData))
	}
	return buildSampleLinux(info, curIn, curOut, prev), nil
}

type LoadAvg struct {
	Load1  float64 `json:"load1"`
	Load5  float64 `json:"load5"`
	Load15 float64 `json:"load15"`
}

func parseLoadavg(text string) *LoadAvg {
	f := strings.Fields(text)
	if len(f) < 3 {
		return nil
	}
	v := make([]float64, 3)
	for i := 0; i < 3; i++ {
		n, err := strconv.ParseFloat(f[i], 64)
		if err != nil {
			return nil
		}
		v[i] = n
	}
	return &LoadAvg{Load1: v[0], Load5: v[1], Load15: v[2]}
}
