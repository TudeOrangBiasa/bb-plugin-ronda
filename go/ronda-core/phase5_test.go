package main

// Phase 5 IO counter parsers: /proc/net/dev sums (loopback excluded,
// malformed lines skipped) and /proc/diskstats whole-disk sector sums
// (partitions, loop and ram excluded), plus the JSON null shape.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// netDevLine builds one /proc/net/dev data line: iface, rx_bytes in
// field 1, filler, tx_bytes in field 9 of the data fields.
func netDevLine(iface string, rx, tx uint64) string {
	return " " + iface + ": " + uitoa(rx) + " 10 0 0 0 0 0 0 " + uitoa(tx) + " 20 0 0 0 0 0 0"
}

func uitoa(v uint64) string {
	if v == 0 {
		return "0"
	}
	digits := ""
	for v > 0 {
		digits = string(rune('0'+v%10)) + digits
		v /= 10
	}
	return digits
}

func TestParseNetDevTotalsExcludesLoAndSkipsMalformed(t *testing.T) {
	text := strings.Join([]string{
		"Inter-|   Receive                                                |  Transmit",
		" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
		netDevLine("lo", 999999, 888888),
		netDevLine("eth0", 1000, 2000),
		netDevLine("wlan0", 500, 250),
		" garbage line without the right shape",
		" bad0: notanumber 1 2 3 4 5 6 7 8",
		" short0: 1 2 3",
		"",
	}, "\n")
	rx, tx, ok := parseNetDevTotals(text)
	if !ok || rx != 1500 || tx != 2250 {
		t.Fatalf("net totals = rx %d tx %d ok %v, want 1500/2250/true (lo excluded)", rx, tx, ok)
	}
	// Loopback only: nothing usable.
	if _, _, ok := parseNetDevTotals(netDevLine("lo", 1, 2)); ok {
		t.Fatal("lo-only net/dev must not parse as usable")
	}
	if _, _, ok := parseNetDevTotals(""); ok {
		t.Fatal("empty net/dev must not parse as usable")
	}
}

// diskstatsLine builds one /proc/diskstats line: major minor name, then
// reads_completed reads_merged sectors_read time... sectors_written ...
func diskstatsLine(name string, sectorsRead, sectorsWritten uint64) string {
	return "   8       0 " + name + " 100 0 " + uitoa(sectorsRead) + " 10 0 0 " + uitoa(sectorsWritten) + " 20 0 0 0 0 0 0"
}

func TestParseDiskstatsTotalsWholeDisksOnly(t *testing.T) {
	text := strings.Join([]string{
		diskstatsLine("sda", 1000, 2000),
		diskstatsLine("sda1", 500, 500),     // partition: excluded
		diskstatsLine("sda2", 250, 250),     // partition: excluded
		diskstatsLine("nvme0n1", 3000, 4000),
		diskstatsLine("nvme0n1p2", 999, 999), // nvme partition: excluded
		diskstatsLine("vdb", 10, 20),
		diskstatsLine("mmcblk0", 100, 100),
		diskstatsLine("loop0", 777, 777), // loop: excluded
		diskstatsLine("ram0", 555, 555),  // ram: excluded
		" malformed line",
		"   8       9 sdz 1 0 x 0 0 0 y 0 0 0 0 0 0", // bad sector numbers: skipped
	}, "\n")
	readBytes, writeBytes, ok := parseDiskstatsTotals(text)
	// read sectors: 1000+3000+10+100 = 4110 -> *512. write: 2000+4000+20+100=6120 -> *512.
	if !ok || readBytes != 4110*512 || writeBytes != 6120*512 {
		t.Fatalf("disk totals = %d/%d ok %v, want %d/%d/true", readBytes, writeBytes, ok, uint64(4110*512), uint64(6120*512))
	}
	if _, _, ok := parseDiskstatsTotals(diskstatsLine("sda1", 5, 5)); ok {
		t.Fatal("partition-only diskstats must not parse as usable")
	}
}

func TestIoCountersFromTextsNullShape(t *testing.T) {
	got := ioCountersFromTexts(netDevLine("eth0", 42, 43), "")
	if got.NetRxBytesTotal == nil || *got.NetRxBytesTotal != 42 || got.NetTxBytesTotal == nil || *got.NetTxBytesTotal != 43 {
		t.Fatalf("net pair = %+v, want 42/43", got)
	}
	if got.DiskReadBytesTotal != nil || got.DiskWriteBytesTotal != nil {
		t.Fatalf("missing diskstats must read null, got %+v", got)
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"diskReadBytesTotal":null`) {
		t.Fatalf("io JSON = %s, want explicit nulls in the object", encoded)
	}
	// Both sources missing: object with all nulls (linux readIoCounters
	// still returns the object; darwin returns nil and omits the field).
	empty := ioCountersFromTexts("", "")
	if empty.DiskReadBytesTotal != nil || empty.NetRxBytesTotal != nil {
		t.Fatalf("empty texts = %+v, want all null", empty)
	}
}

func TestReadIoCountersMissingFilesDegradeToNulls(t *testing.T) {
	dir := t.TempDir()
	got := readIoCounters(filepath.Join(dir, "no-net-dev"), filepath.Join(dir, "no-diskstats"))
	if got == nil || got.DiskReadBytesTotal != nil || got.NetRxBytesTotal != nil {
		t.Fatalf("missing files = %+v, want object with nulls, not a failure", got)
	}
	// One fixture file present, the other missing.
	netPath := filepath.Join(dir, "net_dev")
	if err := os.WriteFile(netPath, []byte(netDevLine("eth0", 7, 8)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got = readIoCounters(netPath, filepath.Join(dir, "no-diskstats"))
	if got.NetRxBytesTotal == nil || *got.NetRxBytesTotal != 7 || got.DiskReadBytesTotal != nil {
		t.Fatalf("one present file = %+v, want net 7 and disk null", got)
	}
}
