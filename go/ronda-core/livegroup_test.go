package main

// Parity fixtures for `classify --group` attribution (server.ts
// attributeByPath, 467-480) and the fake-/proc end-to-end path.
//
// Expected threadIds for TestAttributeByPathMatchesTSFixtures and the
// consumers/threads/byKind JSON in liveGroupFakeExpectedJSON were produced
// by running the actual TS attributeByPath body (copied verbatim from
// server.ts into a /tmp harness) and the actual TS
// groupConsumers/groupByThread/totalsByKind (via test/loader.mjs) on the
// same rows, then hardcoding the captured output here. The fake-proc rows
// below mirror the TS input rows field for field (age 1000 from uptime
// 1000 with starttime 0, cpu 0 from utime/stime 0).

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func strPtrOpt(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

func TestAttributeByPathMatchesTSFixtures(t *testing.T) {
	cases := []struct {
		name    string
		rows    []ProcessRow
		paths   []threadPath
		wantIDs []*string
	}{
		{
			name: "longest path wins over nested parent",
			rows: []ProcessRow{{PID: 1, Command: "node /home/u/work/nested/app.js --flag"}},
			paths: []threadPath{
				{ThreadID: "thr_parent001", Path: "/home/u/work"},
				{ThreadID: "thr_nested999", Path: "/home/u/work/nested"},
			},
			wantIDs: []*string{strPtrForTest("thr_nested999")},
		},
		{
			name: "equal-length paths keep catalog order (stable)",
			rows: []ProcessRow{{PID: 1, Command: "x /home/u/aaaa /home/u/bbbb"}},
			paths: []threadPath{
				{ThreadID: "thr_first111", Path: "/home/u/aaaa"},
				{ThreadID: "thr_second22", Path: "/home/u/bbbb"},
			},
			wantIDs: []*string{strPtrForTest("thr_first111")},
		},
		{
			name: "equal-length paths reversed catalog order",
			rows: []ProcessRow{{PID: 1, Command: "x /home/u/aaaa /home/u/bbbb"}},
			paths: []threadPath{
				{ThreadID: "thr_second22", Path: "/home/u/bbbb"},
				{ThreadID: "thr_first111", Path: "/home/u/aaaa"},
			},
			wantIDs: []*string{strPtrForTest("thr_second22")},
		},
		{
			name: "row with existing threadId untouched",
			rows: []ProcessRow{{PID: 1, Command: "node /home/u/work/nested/app.js thr_existing01", ThreadID: strPtrForTest("thr_existing01")}},
			paths: []threadPath{
				{ThreadID: "thr_nested999", Path: "/home/u/work/nested"},
			},
			wantIDs: []*string{strPtrForTest("thr_existing01")},
		},
		{
			name: "substring match inside longer command",
			rows: []ProcessRow{{PID: 1, Command: "run --cwd=/home/u/workother/x"}},
			paths: []threadPath{
				{ThreadID: "thr_parent001", Path: "/home/u/work"},
			},
			wantIDs: []*string{strPtrForTest("thr_parent001")},
		},
		{
			name: "no match stays null",
			rows: []ProcessRow{{PID: 1, Command: "node /tmp/other.js"}},
			paths: []threadPath{
				{ThreadID: "thr_parent001", Path: "/home/u/work"},
			},
			wantIDs: []*string{nil},
		},
		{
			name: "empty paths array is a no-op",
			rows: []ProcessRow{
				{PID: 1, Command: "node /home/u/work/app.js"},
				{PID: 2, Command: "node x.js", ThreadID: strPtrForTest("thr_keep0001")},
			},
			paths:   []threadPath{},
			wantIDs: []*string{nil, strPtrForTest("thr_keep0001")},
		},
		{
			name: "empty-string path matches every command (JS includes semantics)",
			rows: []ProcessRow{{PID: 1, Command: "anything"}},
			paths: []threadPath{
				{ThreadID: "thr_empty0001", Path: ""},
			},
			wantIDs: []*string{strPtrForTest("thr_empty0001")},
		},
		{
			name: "path shared by two threads is ambiguous and dropped",
			rows: []ProcessRow{{PID: 1, Command: "node /home/u/.bb/workspaces/personal/app.js"}},
			paths: []threadPath{
				{ThreadID: "thr_helper01", Path: "/home/u/.bb/workspaces/personal"},
				{ThreadID: "thr_real0001", Path: "/home/u/.bb/workspaces/personal"},
			},
			wantIDs: []*string{nil},
		},
		{
			name: "unique nested path wins over ambiguous shared parent",
			rows: []ProcessRow{
				{PID: 1, Command: "node /ws/nested/app.js"},
				{PID: 2, Command: "node /ws/other.js"},
			},
			paths: []threadPath{
				{ThreadID: "thr_a0000001", Path: "/ws"},
				{ThreadID: "thr_b0000001", Path: "/ws"},
				{ThreadID: "thr_nested01", Path: "/ws/nested"},
			},
			wantIDs: []*string{strPtrForTest("thr_nested01"), nil},
		},
		{
			name: "duplicate path for the same thread is not ambiguous",
			rows: []ProcessRow{{PID: 1, Command: "node /home/u/work/app.js"}},
			paths: []threadPath{
				{ThreadID: "thr_same0001", Path: "/home/u/work"},
				{ThreadID: "thr_same0001", Path: "/home/u/work"},
			},
			wantIDs: []*string{strPtrForTest("thr_same0001")},
		},
		{
			// JS String.length counts UTF-16 code units: "/😀😀" is 5 in JS
			// but 9 UTF-8 bytes, while "/abcde" is 6 in both. The ASCII path
			// must win, which only holds with UTF-16 length ordering.
			name: "length ordering counts UTF-16 units, not bytes",
			rows: []ProcessRow{{PID: 1, Command: "x /abcde /😀😀 y"}},
			paths: []threadPath{
				{ThreadID: "thr_astral111", Path: "/😀😀"},
				{ThreadID: "thr_ascii1111", Path: "/abcde"},
			},
			wantIDs: []*string{strPtrForTest("thr_ascii1111")},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := attributeByPath(tc.rows, tc.paths)
			if len(got) != len(tc.wantIDs) {
				t.Fatalf("got %d rows, want %d", len(got), len(tc.wantIDs))
			}
			for i, row := range got {
				want := tc.wantIDs[i]
				if (row.ThreadID == nil) != (want == nil) {
					t.Fatalf("row %d threadId = %s, want %s", i, strPtrOpt(row.ThreadID), strPtrOpt(want))
				}
				if row.ThreadID != nil && *row.ThreadID != *want {
					t.Fatalf("row %d threadId = %s, want %s", i, *row.ThreadID, *want)
				}
			}
		})
	}
}

func strPtrForTest(s string) *string { return &s }

// The TS attributeByPath maps to new row objects for matched rows and never
// mutates its input rows; the Go port copies the slice for the same reason.
func TestAttributeByPathLeavesInputUntouched(t *testing.T) {
	rows := []ProcessRow{{PID: 1, Command: "node /home/u/work/nested/app.js"}}
	paths := []threadPath{{ThreadID: "thr_nested999", Path: "/home/u/work/nested"}}
	got := attributeByPath(rows, paths)
	if got[0].ThreadID == nil || *got[0].ThreadID != "thr_nested999" {
		t.Fatalf("attributed threadId = %s", strPtrOpt(got[0].ThreadID))
	}
	if rows[0].ThreadID != nil {
		t.Fatalf("input row mutated to %s", *rows[0].ThreadID)
	}
}

func TestLiveGroupRejectsNonLiveModes(t *testing.T) {
	for _, args := range [][]string{
		{"--group", "--stdin"},
		{"--group", "--file", "/nonexistent/ps.txt"},
		{"--group", "--stdin", "--file", "/nonexistent/ps.txt"},
	} {
		err := runClassify(args)
		if err == nil {
			t.Fatalf("runClassify(%v) succeeded, want --group rejection", args)
		}
		if !strings.Contains(err.Error(), "--group is live-only") {
			t.Fatalf("runClassify(%v) error = %v, want live-only rejection", args, err)
		}
	}
}

func TestLiveGroupStdinLimit(t *testing.T) {
	old := groupStdinLimit
	defer func() { groupStdinLimit = old }()
	valid := []byte(`{"titles":{},"paths":[]}`)
	groupStdinLimit = int64(len(valid))
	if _, err := readLiveGroupConfig(bytes.NewReader(valid)); err != nil {
		t.Fatalf("at-limit config err = %v", err)
	}
	over := append(append([]byte{}, valid...), ' ')
	if _, err := readLiveGroupConfig(bytes.NewReader(over)); err == nil {
		t.Fatal("over-limit config succeeded, want error")
	}
	if _, err := decodeLiveGroupConfig(valid[:10]); err == nil {
		t.Fatal("truncated decode succeeded, want error")
	}
}

// --- fake /proc tree -------------------------------------------------------

type fakeProc struct {
	pid  int
	ppid int
	argv []string
	mib  int64
}

var fakeProcs = []fakeProc{
	// systemd (pid 1) is a system row: present in rows, excluded from grouping.
	{pid: 1, ppid: 0, argv: []string{"/lib/systemd/systemd"}, mib: 10},
	// bb parent (hard stop for grouping) with an agent child and an
	// other child that attributes to the nested worktree.
	{pid: 100, ppid: 1, argv: []string{"/opt/bb-app/server/dist/main", "--x"}, mib: 60},
	{pid: 101, ppid: 100, argv: []string{"/usr/local/bin/opencode", "--thread", "thr_agent001"}, mib: 50},
	{pid: 102, ppid: 100, argv: []string{"node", "/home/u/work/nested/app.js"}, mib: 45},
	// toolchain child of the agent: agent is a hard stop, stays its own group.
	{pid: 103, ppid: 101, argv: []string{"tsc", "--noEmit"}, mib: 40},
	// chromium tree collapsing to one browser-automation consumer.
	{pid: 200, ppid: 1, argv: []string{"/usr/bin/chromium", "--headless", "--remote-debugging-port=9222"}, mib: 55},
	{pid: 201, ppid: 200, argv: []string{"/usr/bin/chromium", "--headless", "--gpu"}, mib: 35},
	// nested-worktree command but an existing threadId in argv: untouched.
	{pid: 300, ppid: 1, argv: []string{"node", "/home/u/work/nested/server.js", "thr_existing01"}, mib: 48},
	// no path match: stays null, still its own consumer.
	{pid: 301, ppid: 1, argv: []string{"node", "/tmp/other.js"}, mib: 33},
	// below the 32 MiB grouping floor: row present, no consumer.
	{pid: 302, ppid: 1, argv: []string{"node", "/tmp/small.js"}, mib: 1},
}

func writeFakeProcTree(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "uptime"), []byte("1000.00 500.00\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pageSize := int64(os.Getpagesize())
	for _, p := range fakeProcs {
		dir := filepath.Join(root, strconv.Itoa(p.pid))
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		comm := filepath.Base(p.argv[0])
		// stat tail fields (after the last ')'): [0]=state [1]=ppid
		// [11]=utime [12]=stime [19]=starttime(0 -> age = uptime = 1000).
		tail := make([]string, 22)
		for i := range tail {
			tail[i] = "0"
		}
		tail[0] = "S"
		tail[1] = strconv.Itoa(p.ppid)
		stat := fmt.Sprintf("%d (%s) %s\n", p.pid, comm, strings.Join(tail, " "))
		write := func(name, content string) {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		write("stat", stat)
		pages := p.mib * 1024 * 1024 / pageSize
		write("statm", fmt.Sprintf("0 %d 0 0 0 0 0\n", pages))
		write("cmdline", strings.Join(p.argv, "\x00")+"\x00")
		write("comm", comm+"\n")
		write("status", "Name:\t"+comm+"\nUid:\t1000\t1000\t1000\t1000\n")
	}
	return root
}

// runClassifyCaptured swaps os.Stdin/os.Stdout around one runClassify call.
// Tests using it must not run in parallel.
func runClassifyCaptured(t *testing.T, args []string, stdin string) (string, error) {
	t.Helper()
	oldIn, oldOut := os.Stdin, os.Stdout
	defer func() { os.Stdin, os.Stdout = oldIn, oldOut }()

	inR, inW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inW.WriteString(stdin); err != nil {
		t.Fatal(err)
	}
	if err := inW.Close(); err != nil {
		t.Fatal(err)
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdin, os.Stdout = inR, outW
	runErr := runClassify(args)
	_ = outW.Close()
	os.Stdin, os.Stdout = oldIn, oldOut
	out, err := io.ReadAll(outR)
	if err != nil {
		t.Fatal(err)
	}
	_ = inR.Close()
	_ = outR.Close()
	return string(out), runErr
}

const liveGroupFakeConfigJSON = `{"titles":{"thr_nested999":"Nested worktree","thr_existing01":"Existing thread","thr_agent001":"Agent thread","thr_parent001":"Parent worktree"},"paths":[{"threadId":"thr_parent001","path":"/home/u/work"},{"threadId":"thr_nested999","path":"/home/u/work/nested"}]}`

// TS-generated (groupConsumers/groupByThread/totalsByKind over the attributed
// fake-proc rows in RSS-descending order). Integers encode 1000 for
// ageSeconds; Go unmarshals them to float64 1000, matching the live read.
const liveGroupFakeExpectedJSON = `{"consumers":[{"id":"pid:200","label":"Headless browser (2 processes)","detail":"/usr/bin/chromium --headless --remote-debugging-port=9222","kind":"browser-automation","bytes":94371840,"processCount":2,"rootPid":200,"parentPid":1,"pids":[200,201],"ageSeconds":1000,"cpuPercent":0,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:100","label":"main","detail":"/opt/bb-app/server/dist/main --x","kind":"bb","bytes":62914560,"processCount":1,"rootPid":100,"parentPid":1,"pids":[100],"ageSeconds":1000,"cpuPercent":0,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:101","label":"Agent: opencode","detail":"/usr/local/bin/opencode --thread thr_agent001","kind":"agent","bytes":52428800,"processCount":1,"rootPid":101,"parentPid":100,"pids":[101],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_agent001","threadTitle":"Agent thread","port":null},{"id":"pid:300","label":"node","detail":"node /home/u/work/nested/server.js thr_existing01","kind":"other","bytes":50331648,"processCount":1,"rootPid":300,"parentPid":1,"pids":[300],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_existing01","threadTitle":"Existing thread","port":null},{"id":"pid:102","label":"node","detail":"node /home/u/work/nested/app.js","kind":"other","bytes":47185920,"processCount":1,"rootPid":102,"parentPid":100,"pids":[102],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_nested999","threadTitle":"Nested worktree","port":null},{"id":"pid:103","label":"tsc (build)","detail":"tsc --noEmit","kind":"toolchain","bytes":41943040,"processCount":1,"rootPid":103,"parentPid":101,"pids":[103],"ageSeconds":1000,"cpuPercent":0,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:301","label":"node","detail":"node /tmp/other.js","kind":"other","bytes":34603008,"processCount":1,"rootPid":301,"parentPid":1,"pids":[301],"ageSeconds":1000,"cpuPercent":0,"threadId":null,"threadTitle":null,"port":null}],"threads":[{"id":"thread:thr_agent001","label":"Agent thread","detail":"Agent: opencode 50.0 MB","kind":"agent","bytes":52428800,"processCount":1,"rootPid":101,"parentPid":100,"pids":[101],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_agent001","threadTitle":"Agent thread","port":null},{"id":"thread:thr_existing01","label":"Existing thread","detail":"node 48.0 MB","kind":"other","bytes":50331648,"processCount":1,"rootPid":300,"parentPid":1,"pids":[300],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_existing01","threadTitle":"Existing thread","port":null},{"id":"thread:thr_nested999","label":"Nested worktree","detail":"node 45.0 MB","kind":"other","bytes":47185920,"processCount":1,"rootPid":102,"parentPid":100,"pids":[102],"ageSeconds":1000,"cpuPercent":0,"threadId":"thr_nested999","threadTitle":"Nested worktree","port":null}],"byKind":[{"kind":"other","bytes":132120576,"count":3},{"kind":"browser-automation","bytes":94371840,"count":2},{"kind":"bb","bytes":62914560,"count":1},{"kind":"agent","bytes":52428800,"count":1},{"kind":"toolchain","bytes":41943040,"count":1}]}`

func TestLiveGroupFakeProcEndToEnd(t *testing.T) {
	root := writeFakeProcTree(t)
	stdout, err := runClassifyCaptured(t,
		[]string{"--group", "--top", "0", "--proc-root", root},
		liveGroupFakeConfigJSON)
	if err != nil {
		t.Fatalf("classify --group err = %v (stdout %q)", err, stdout)
	}
	var got liveGroupOutput
	if err := json.Unmarshal([]byte(stdout), &got); err != nil {
		t.Fatalf("decode livegroup output: %v\n%s", err, stdout)
	}
	if got.Source != "live" {
		t.Fatalf("source = %q, want live", got.Source)
	}
	if got.Count != len(fakeProcs) {
		t.Fatalf("count = %d, want %d (all parsed rows)", got.Count, len(fakeProcs))
	}
	wantOrder := []int{100, 200, 101, 300, 102, 103, 201, 301, 1, 302}
	if len(got.Rows) != len(wantOrder) {
		t.Fatalf("rows = %d, want %d", len(got.Rows), len(wantOrder))
	}
	for i, pid := range wantOrder {
		if got.Rows[i].PID != pid {
			t.Fatalf("rows[%d].pid = %d, want %d (RSS-desc order)", i, got.Rows[i].PID, pid)
		}
	}
	wantThreads := map[int]*string{
		1: nil, 100: nil, 101: strPtrForTest("thr_agent001"), 102: strPtrForTest("thr_nested999"),
		103: nil, 200: nil, 201: nil, 300: strPtrForTest("thr_existing01"), 301: nil, 302: nil,
	}
	for _, row := range got.Rows {
		want := wantThreads[row.PID]
		if (row.ThreadID == nil) != (want == nil) || (row.ThreadID != nil && *row.ThreadID != *want) {
			t.Fatalf("pid %d threadId = %s, want %s", row.PID, strPtrOpt(row.ThreadID), strPtrOpt(want))
		}
	}
	wantKinds := map[int]ProcessKind{
		1: KindSystem, 100: KindBB, 101: KindAgent, 102: KindOther, 103: KindToolchain,
		200: KindBrowserAutomation, 201: KindBrowserAutomation, 300: KindOther, 301: KindOther, 302: KindOther,
	}
	for _, row := range got.Rows {
		if row.Kind != wantKinds[row.PID] {
			t.Fatalf("pid %d kind = %s, want %s", row.PID, row.Kind, wantKinds[row.PID])
		}
	}
	var want struct {
		Consumers []Consumer  `json:"consumers"`
		Threads   []Consumer  `json:"threads"`
		ByKind    []KindTotal `json:"byKind"`
	}
	if err := json.Unmarshal([]byte(liveGroupFakeExpectedJSON), &want); err != nil {
		t.Fatal(err)
	}
	// Phase 4: the fake stat files carry utime=stime=0 in both snapshots,
	// so every live row gets a real instant reading of 0 (not nil). The
	// TS-generated fixture above predates the field; pin it here rather
	// than rewriting the captured JSON.
	for i := range want.Consumers {
		v := 0.0
		want.Consumers[i].InstantCPUPercent = &v
	}
	for i := range want.Threads {
		v := 0.0
		want.Threads[i].InstantCPUPercent = &v
	}
	for _, row := range got.Rows {
		if row.InstantCPUPercent == nil || *row.InstantCPUPercent != 0 {
			t.Fatalf("pid %d instantCpuPercent = %v, want real 0", row.PID, row.InstantCPUPercent)
		}
	}
	if !reflect.DeepEqual(got.Consumers, want.Consumers) {
		gotJSON, _ := json.Marshal(got.Consumers)
		t.Fatalf("consumers mismatch\ngot:  %s\nwant: %s", gotJSON, mustMixedJSON(t, want.Consumers))
	}
	if !reflect.DeepEqual(got.Threads, want.Threads) {
		gotJSON, _ := json.Marshal(got.Threads)
		t.Fatalf("threads mismatch\ngot:  %s\nwant: %s", gotJSON, mustMixedJSON(t, want.Threads))
	}
	if !reflect.DeepEqual(got.ByKind, want.ByKind) {
		gotJSON, _ := json.Marshal(got.ByKind)
		t.Fatalf("byKind mismatch\ngot:  %s\nwant: %s", gotJSON, mustMixedJSON(t, want.ByKind))
	}
}

func mustMixedJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Plain classify on the same fake tree must keep its slice-1 shape:
// source/count/processes, no grouping fields, rows unattributed by path.
func TestClassifyWithoutGroupUnchangedOnFakeProc(t *testing.T) {
	root := writeFakeProcTree(t)
	stdout, err := runClassifyCaptured(t,
		[]string{"--top", "0", "--proc-root", root}, "")
	if err != nil {
		t.Fatalf("classify err = %v", err)
	}
	var got classifyOutput
	if err := json.Unmarshal([]byte(stdout), &got); err != nil {
		t.Fatalf("decode classify output: %v\n%s", err, stdout)
	}
	if got.Source != "live" || got.Count != len(fakeProcs) || len(got.Processes) != len(fakeProcs) {
		t.Fatalf("classify source=%q count=%d rows=%d", got.Source, got.Count, len(got.Processes))
	}
	if got.Processes[0].PID != 100 {
		t.Fatalf("first row pid = %d, want 100 (largest RSS)", got.Processes[0].PID)
	}
	for _, row := range got.Processes {
		if row.PID == 102 && row.ThreadID != nil {
			t.Fatalf("plain classify attributed pid 102 to %s; attribution is --group only", *row.ThreadID)
		}
	}
	if strings.Contains(stdout, `"consumers"`) {
		t.Fatal("plain classify output grew a consumers field")
	}
}

func TestLiveGroupBadConfigErrorsCleanly(t *testing.T) {
	root := writeFakeProcTree(t)
	stdout, err := runClassifyCaptured(t,
		[]string{"--group", "--top", "0", "--proc-root", root}, "not json")
	if err == nil {
		t.Fatal("bad stdin config succeeded, want error")
	}
	if stdout != "" {
		t.Fatalf("bad config printed stdout %q, want none", stdout)
	}
}
