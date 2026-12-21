package main

// Parity fixtures for the grouping port (lib/procs.ts 207-369).
// groupFixtureInputJSON and groupExpectedJSON were produced by running the
// actual TS groupConsumers/groupByThread/totalsByKind (via test/loader.mjs)
// on these exact rows and titles, then hardcoding the captured JSON here.
// Coverage, by fixture row group:
//   (1) headless chrome tree 100-102 collapses to one browser-automation
//       consumer with " (3 processes)" suffix.
//   (2) dev-server root 200 with port 4899 label, "other" compiler child
//       201 climbing, and other grandchild 202 climbing through it.
//   (3) toolchain child 301 under "other" parent 300 does NOT climb.
//   (4) test-runner 401 under bb 400 not absorbed; dev-server 501 under
//       agent 500 not absorbed (bb/agent hard stops).
//   (5) system row 600 excluded entirely; its child 601 stays its own group.
//   (6) ppid cycle 700<->701 terminates as two single consumers.
//   (7) exactly 32 MiB group 800 included; 32 MiB-1 group 801 excluded.
//   (8) mixed-thread tree 900-902 yields threadId null; single-thread trees
//       carry their thread; root.threadId 1000 wins over member 1001.
//   (9) dev-server 501 has null root port, consumer port falls back to first
//       member with a port (502 -> 5173) while the label stays portless.
//   (10) thread thr_hhhhhhhh has 6 consumers: detail capped at 4 entries
//       with formatBytes values, ageSeconds is the max (999), and the
//       missing title falls back to the threadId for label/threadTitle.
//   (11) totalsByKind sums over the expected consumers (checked by the
//       deep-equal on byKind, plus the explicit sums below).
// Row 1200 carries an unknown kind string ("weird-kind") and must pass
// through untouched, exactly as the TS functions treat any kind value.

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

const groupFixtureInputJSON = `{"rows":[{"pid":100,"ppid":1,"rssBytes":104857600,"ageSeconds":100,"cpuPercent":5,"user":"demo","command":"chrome-headless-shell --headless --remote-debugging-pipe","name":"chrome-headless-shell","kind":"browser-automation","threadId":"thr_aaaaaaaa","port":null},{"pid":101,"ppid":100,"rssBytes":52428800,"ageSeconds":90,"cpuPercent":2,"user":"demo","command":"chrome --type=gpu-process --headless","name":"chrome","kind":"browser-automation","threadId":"thr_aaaaaaaa","port":null},{"pid":102,"ppid":101,"rssBytes":31457280,"ageSeconds":80,"cpuPercent":1,"user":"demo","command":"chrome --type=renderer --headless","name":"chrome","kind":"browser-automation","threadId":"thr_aaaaaaaa","port":null},{"pid":200,"ppid":1,"rssBytes":83886080,"ageSeconds":200,"cpuPercent":3,"user":"demo","command":"next-server (v16.3.4)","name":"next-server","kind":"dev-server","threadId":"thr_bbbbbbbb","port":4899},{"pid":201,"ppid":200,"rssBytes":41943040,"ageSeconds":180,"cpuPercent":1.5,"user":"demo","command":"node compiler fork","name":"node","kind":"other","threadId":"thr_bbbbbbbb","port":null},{"pid":202,"ppid":201,"rssBytes":10485760,"ageSeconds":170,"cpuPercent":0.5,"user":"demo","command":"node compiler worker","name":"node","kind":"other","threadId":"thr_bbbbbbbb","port":null},{"pid":300,"ppid":1,"rssBytes":73400320,"ageSeconds":60,"cpuPercent":0.5,"user":"demo","command":"sh -c npm run build","name":"sh","kind":"other","threadId":null,"port":null},{"pid":301,"ppid":300,"rssBytes":62914560,"ageSeconds":60,"cpuPercent":4,"user":"demo","command":"tsc --noEmit","name":"tsc","kind":"toolchain","threadId":null,"port":null},{"pid":400,"ppid":1,"rssBytes":209715200,"ageSeconds":500,"cpuPercent":6,"user":"demo","command":"bb server","name":"bb","kind":"bb","threadId":null,"port":null},{"pid":401,"ppid":400,"rssBytes":94371840,"ageSeconds":50,"cpuPercent":7,"user":"demo","command":"node jest.js","name":"node","kind":"test-runner","threadId":"thr_aaaaaaaa","port":null},{"pid":500,"ppid":1,"rssBytes":157286400,"ageSeconds":300,"cpuPercent":2,"user":"demo","command":"opencode serve","name":"opencode","kind":"agent","threadId":"thr_cccccccc","port":null},{"pid":501,"ppid":500,"rssBytes":57671680,"ageSeconds":120,"cpuPercent":1,"user":"demo","command":"vite","name":"vite","kind":"dev-server","threadId":null,"port":null},{"pid":502,"ppid":501,"rssBytes":20971520,"ageSeconds":110,"cpuPercent":0.5,"user":"demo","command":"esbuild worker","name":"esbuild","kind":"other","threadId":null,"port":5173},{"pid":600,"ppid":0,"rssBytes":524288000,"ageSeconds":9999,"cpuPercent":0,"user":"demo","command":"systemd --system","name":"systemd","kind":"system","threadId":null,"port":null},{"pid":601,"ppid":600,"rssBytes":47185920,"ageSeconds":40,"cpuPercent":0.5,"user":"demo","command":"foo daemon","name":"foo","kind":"other","threadId":null,"port":null},{"pid":700,"ppid":701,"rssBytes":41943040,"ageSeconds":60,"cpuPercent":2,"user":"demo","command":"cargo build","name":"cargo","kind":"toolchain","threadId":null,"port":null},{"pid":701,"ppid":700,"rssBytes":41943040,"ageSeconds":60,"cpuPercent":2,"user":"demo","command":"cargo build worker","name":"cargo","kind":"toolchain","threadId":null,"port":null},{"pid":800,"ppid":1,"rssBytes":33554432,"ageSeconds":60,"cpuPercent":0.5,"user":"demo","command":"edge-exact","name":"edge-exact","kind":"other","threadId":null,"port":null},{"pid":801,"ppid":1,"rssBytes":33554431,"ageSeconds":60,"cpuPercent":0.5,"user":"demo","command":"edge-below","name":"edge-below","kind":"other","threadId":null,"port":null},{"pid":900,"ppid":1,"rssBytes":62914560,"ageSeconds":60,"cpuPercent":3,"user":"demo","command":"gradle build","name":"gradle","kind":"toolchain","threadId":null,"port":null},{"pid":901,"ppid":900,"rssBytes":35651584,"ageSeconds":60,"cpuPercent":1,"user":"demo","command":"java worker a","name":"java","kind":"other","threadId":"thr_dddddddd","port":null},{"pid":902,"ppid":900,"rssBytes":35651584,"ageSeconds":60,"cpuPercent":1,"user":"demo","command":"java worker b","name":"java","kind":"other","threadId":"thr_eeeeeeee","port":null},{"pid":1000,"ppid":1,"rssBytes":68157440,"ageSeconds":70,"cpuPercent":5,"user":"demo","command":"node vitest","name":"node","kind":"test-runner","threadId":"thr_ffffffff","port":null},{"pid":1001,"ppid":1000,"rssBytes":36700160,"ageSeconds":60,"cpuPercent":1,"user":"demo","command":"node worker","name":"node","kind":"other","threadId":"thr_gggggggg","port":null},{"pid":1100,"ppid":1,"rssBytes":94371840,"ageSeconds":100,"cpuPercent":1,"user":"demo","command":"tsc --noEmit a","name":"tsc","kind":"toolchain","threadId":"thr_hhhhhhhh","port":null},{"pid":1101,"ppid":1,"rssBytes":89128960,"ageSeconds":200,"cpuPercent":1,"user":"demo","command":"node jest b","name":"node","kind":"test-runner","threadId":"thr_hhhhhhhh","port":null},{"pid":1102,"ppid":1,"rssBytes":83886080,"ageSeconds":999,"cpuPercent":1,"user":"demo","command":"vite --port 3000","name":"vite","kind":"dev-server","threadId":"thr_hhhhhhhh","port":3000},{"pid":1103,"ppid":1,"rssBytes":78643200,"ageSeconds":300,"cpuPercent":1,"user":"demo","command":"chrome --headless c","name":"chrome","kind":"browser-automation","threadId":"thr_hhhhhhhh","port":null},{"pid":1104,"ppid":1,"rssBytes":73400320,"ageSeconds":400,"cpuPercent":1,"user":"demo","command":"foo d","name":"foo","kind":"other","threadId":"thr_hhhhhhhh","port":null},{"pid":1105,"ppid":1,"rssBytes":68157440,"ageSeconds":500,"cpuPercent":1,"user":"demo","command":"cargo build e","name":"cargo","kind":"toolchain","threadId":"thr_hhhhhhhh","port":null},{"pid":1200,"ppid":1,"rssBytes":50331648,"ageSeconds":60,"cpuPercent":1,"user":"demo","command":"enigma run","name":"enigma","kind":"weird-kind","threadId":null,"port":null}],"titles":{"thr_aaaaaaaa":"Chrome thread","thr_bbbbbbbb":"Dev thread","thr_cccccccc":"Agent thread","thr_ffffffff":"Runner thread"}}`

const groupExpectedJSON = `{"consumers":[{"id":"pid:400","label":"bb","detail":"bb server","kind":"bb","bytes":209715200,"processCount":1,"rootPid":400,"parentPid":1,"pids":[400],"ageSeconds":500,"cpuPercent":6,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:100","label":"Headless browser (3 processes)","detail":"chrome-headless-shell --headless --remote-debugging-pipe","kind":"browser-automation","bytes":188743680,"processCount":3,"rootPid":100,"parentPid":1,"pids":[100,101,102],"ageSeconds":100,"cpuPercent":8,"threadId":"thr_aaaaaaaa","threadTitle":"Chrome thread","port":null},{"id":"pid:500","label":"Agent: opencode","detail":"opencode serve","kind":"agent","bytes":157286400,"processCount":1,"rootPid":500,"parentPid":1,"pids":[500],"ageSeconds":300,"cpuPercent":2,"threadId":"thr_cccccccc","threadTitle":"Agent thread","port":null},{"id":"pid:200","label":"Dev server on :4899 (3 processes)","detail":"next-server (v16.3.4)","kind":"dev-server","bytes":136314880,"processCount":3,"rootPid":200,"parentPid":1,"pids":[200,201,202],"ageSeconds":200,"cpuPercent":5,"threadId":"thr_bbbbbbbb","threadTitle":"Dev thread","port":4899},{"id":"pid:900","label":"gradle (build) (3 processes)","detail":"gradle build","kind":"toolchain","bytes":134217728,"processCount":3,"rootPid":900,"parentPid":1,"pids":[900,901,902],"ageSeconds":60,"cpuPercent":5,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:1000","label":"Test runner (2 processes)","detail":"node vitest","kind":"test-runner","bytes":104857600,"processCount":2,"rootPid":1000,"parentPid":1,"pids":[1000,1001],"ageSeconds":70,"cpuPercent":6,"threadId":"thr_ffffffff","threadTitle":"Runner thread","port":null},{"id":"pid:401","label":"Test runner","detail":"node jest.js","kind":"test-runner","bytes":94371840,"processCount":1,"rootPid":401,"parentPid":400,"pids":[401],"ageSeconds":50,"cpuPercent":7,"threadId":"thr_aaaaaaaa","threadTitle":"Chrome thread","port":null},{"id":"pid:1100","label":"tsc (build)","detail":"tsc --noEmit a","kind":"toolchain","bytes":94371840,"processCount":1,"rootPid":1100,"parentPid":1,"pids":[1100],"ageSeconds":100,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":null},{"id":"pid:1101","label":"Test runner","detail":"node jest b","kind":"test-runner","bytes":89128960,"processCount":1,"rootPid":1101,"parentPid":1,"pids":[1101],"ageSeconds":200,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":null},{"id":"pid:1102","label":"Dev server on :3000","detail":"vite --port 3000","kind":"dev-server","bytes":83886080,"processCount":1,"rootPid":1102,"parentPid":1,"pids":[1102],"ageSeconds":999,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":3000},{"id":"pid:501","label":"Dev server (2 processes)","detail":"vite","kind":"dev-server","bytes":78643200,"processCount":2,"rootPid":501,"parentPid":500,"pids":[501,502],"ageSeconds":120,"cpuPercent":1.5,"threadId":null,"threadTitle":null,"port":5173},{"id":"pid:1103","label":"Headless browser","detail":"chrome --headless c","kind":"browser-automation","bytes":78643200,"processCount":1,"rootPid":1103,"parentPid":1,"pids":[1103],"ageSeconds":300,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":null},{"id":"pid:300","label":"sh","detail":"sh -c npm run build","kind":"other","bytes":73400320,"processCount":1,"rootPid":300,"parentPid":1,"pids":[300],"ageSeconds":60,"cpuPercent":0.5,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:1104","label":"foo","detail":"foo d","kind":"other","bytes":73400320,"processCount":1,"rootPid":1104,"parentPid":1,"pids":[1104],"ageSeconds":400,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":null},{"id":"pid:1105","label":"cargo (build)","detail":"cargo build e","kind":"toolchain","bytes":68157440,"processCount":1,"rootPid":1105,"parentPid":1,"pids":[1105],"ageSeconds":500,"cpuPercent":1,"threadId":"thr_hhhhhhhh","threadTitle":null,"port":null},{"id":"pid:301","label":"tsc (build)","detail":"tsc --noEmit","kind":"toolchain","bytes":62914560,"processCount":1,"rootPid":301,"parentPid":300,"pids":[301],"ageSeconds":60,"cpuPercent":4,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:1200","label":"enigma","detail":"enigma run","kind":"weird-kind","bytes":50331648,"processCount":1,"rootPid":1200,"parentPid":1,"pids":[1200],"ageSeconds":60,"cpuPercent":1,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:601","label":"foo","detail":"foo daemon","kind":"other","bytes":47185920,"processCount":1,"rootPid":601,"parentPid":600,"pids":[601],"ageSeconds":40,"cpuPercent":0.5,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:701","label":"cargo (build)","detail":"cargo build worker","kind":"toolchain","bytes":41943040,"processCount":1,"rootPid":701,"parentPid":700,"pids":[700],"ageSeconds":60,"cpuPercent":2,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:700","label":"cargo (build)","detail":"cargo build","kind":"toolchain","bytes":41943040,"processCount":1,"rootPid":700,"parentPid":701,"pids":[701],"ageSeconds":60,"cpuPercent":2,"threadId":null,"threadTitle":null,"port":null},{"id":"pid:800","label":"edge-exact","detail":"edge-exact","kind":"other","bytes":33554432,"processCount":1,"rootPid":800,"parentPid":1,"pids":[800],"ageSeconds":60,"cpuPercent":0.5,"threadId":null,"threadTitle":null,"port":null}],"threads":[{"id":"thread:thr_hhhhhhhh","label":"thr_hhhhhhhh","detail":"tsc (build) 90.0 MB \u00b7 Test runner 85.0 MB \u00b7 Dev server on :3000 80.0 MB \u00b7 Headless browser 75.0 MB","kind":"toolchain","bytes":487587840,"processCount":6,"rootPid":1100,"parentPid":1,"pids":[1100,1101,1102,1103,1104,1105],"ageSeconds":999,"cpuPercent":6,"threadId":"thr_hhhhhhhh","threadTitle":"thr_hhhhhhhh","port":3000},{"id":"thread:thr_aaaaaaaa","label":"Chrome thread","detail":"Headless browser (3 processes) 180 MB \u00b7 Test runner 90.0 MB","kind":"browser-automation","bytes":283115520,"processCount":4,"rootPid":100,"parentPid":1,"pids":[100,101,102,401],"ageSeconds":100,"cpuPercent":15,"threadId":"thr_aaaaaaaa","threadTitle":"Chrome thread","port":null},{"id":"thread:thr_cccccccc","label":"Agent thread","detail":"Agent: opencode 150 MB","kind":"agent","bytes":157286400,"processCount":1,"rootPid":500,"parentPid":1,"pids":[500],"ageSeconds":300,"cpuPercent":2,"threadId":"thr_cccccccc","threadTitle":"Agent thread","port":null},{"id":"thread:thr_bbbbbbbb","label":"Dev thread","detail":"Dev server on :4899 (3 processes) 130 MB","kind":"dev-server","bytes":136314880,"processCount":3,"rootPid":200,"parentPid":1,"pids":[200,201,202],"ageSeconds":200,"cpuPercent":5,"threadId":"thr_bbbbbbbb","threadTitle":"Dev thread","port":4899},{"id":"thread:thr_ffffffff","label":"Runner thread","detail":"Test runner (2 processes) 100 MB","kind":"test-runner","bytes":104857600,"processCount":2,"rootPid":1000,"parentPid":1,"pids":[1000,1001],"ageSeconds":70,"cpuPercent":6,"threadId":"thr_ffffffff","threadTitle":"Runner thread","port":null}],"byKind":[{"kind":"toolchain","bytes":443547648,"count":8},{"kind":"dev-server","bytes":298844160,"count":6},{"kind":"test-runner","bytes":288358400,"count":4},{"kind":"browser-automation","bytes":267386880,"count":4},{"kind":"other","bytes":227540992,"count":4},{"kind":"bb","bytes":209715200,"count":1},{"kind":"agent","bytes":157286400,"count":1},{"kind":"weird-kind","bytes":50331648,"count":1}]}`

func loadGroupFixture(t *testing.T) (groupInput, groupOutput) {
	t.Helper()
	var in groupInput
	if err := json.Unmarshal([]byte(groupFixtureInputJSON), &in); err != nil {
		t.Fatalf("fixture input: %v", err)
	}
	var want groupOutput
	if err := json.Unmarshal([]byte(groupExpectedJSON), &want); err != nil {
		t.Fatalf("fixture expected: %v", err)
	}
	return in, want
}

func consumerByID(consumers []Consumer, id string) *Consumer {
	for i := range consumers {
		if consumers[i].ID == id {
			return &consumers[i]
		}
	}
	return nil
}

func TestGroupParityAgainstTSFixture(t *testing.T) {
	in, want := loadGroupFixture(t)
	got := computeGroup(in.Rows, in.Titles, in.MinBytes)
	if !reflect.DeepEqual(got, want) {
		gotJSON, _ := json.Marshal(got)
		t.Fatalf("group output mismatch\ngot:  %s\nwant: %s", gotJSON, groupExpectedJSON)
	}
}

func TestGroupFixtureCoverageSpotChecks(t *testing.T) {
	in, _ := loadGroupFixture(t)
	got := computeGroup(in.Rows, in.Titles, in.MinBytes)

	// (1) chrome tree collapsed, suffix, summed bytes/cpu, pids in order.
	chrome := consumerByID(got.Consumers, "pid:100")
	if chrome == nil || chrome.Label != "Headless browser (3 processes)" || chrome.Bytes != 180*1024*1024 || chrome.ProcessCount != 3 {
		t.Fatalf("chrome consumer = %+v", chrome)
	}
	if !reflect.DeepEqual(chrome.Pids, []int{100, 101, 102}) {
		t.Fatalf("chrome pids = %v", chrome.Pids)
	}

	// (2) dev-server with port label; other children climbed in.
	dev := consumerByID(got.Consumers, "pid:200")
	if dev == nil || dev.Label != "Dev server on :4899 (3 processes)" || dev.Port == nil || *dev.Port != 4899 {
		t.Fatalf("dev consumer = %+v port=%v", dev, dev.Port)
	}

	// (3) classified child under other parent stayed separate.
	if c := consumerByID(got.Consumers, "pid:301"); c == nil || c.Label != "tsc (build)" || c.ParentPid != 300 {
		t.Fatalf("toolchain child = %+v", c)
	}
	if c := consumerByID(got.Consumers, "pid:300"); c == nil || c.ProcessCount != 1 {
		t.Fatalf("other parent = %+v", c)
	}

	// (4) bb and agent hard stops kept children out of the parent groups.
	if c := consumerByID(got.Consumers, "pid:400"); c == nil || c.ProcessCount != 1 {
		t.Fatalf("bb consumer = %+v", c)
	}
	if c := consumerByID(got.Consumers, "pid:500"); c == nil || c.Label != "Agent: opencode" || c.ProcessCount != 1 {
		t.Fatalf("agent consumer = %+v", c)
	}
	if c := consumerByID(got.Consumers, "pid:401"); c == nil || c.Label != "Test runner" {
		t.Fatalf("bb child = %+v", c)
	}

	// (5) system excluded entirely.
	for _, c := range got.Consumers {
		if c.Kind == KindSystem || c.RootPid == 600 {
			t.Fatalf("system row leaked into consumers: %+v", c)
		}
	}
	for _, p := range got.Consumers {
		for _, pid := range p.Pids {
			if pid == 600 {
				t.Fatalf("system pid 600 is a member of %+v", p)
			}
		}
	}

	// (6) cycle terminated as two single-member toolchain groups.
	if c1, c2 := consumerByID(got.Consumers, "pid:700"), consumerByID(got.Consumers, "pid:701"); c1 == nil || c2 == nil || c1.ProcessCount != 1 || c2.ProcessCount != 1 {
		t.Fatalf("cycle consumers = %+v %+v", c1, c2)
	}

	// (7) minBytes boundary: exactly 32 MiB in, one byte below out.
	if consumerByID(got.Consumers, "pid:800") == nil {
		t.Fatal("exactly-32MiB group missing")
	}
	if consumerByID(got.Consumers, "pid:801") != nil {
		t.Fatal("below-32MiB group should be excluded")
	}

	// (8) mixed-thread tree -> null; root thread wins over members.
	if c := consumerByID(got.Consumers, "pid:900"); c == nil || c.ThreadID != nil || c.ThreadTitle != nil {
		t.Fatalf("mixed-thread consumer = %+v", c)
	}
	if c := consumerByID(got.Consumers, "pid:1000"); c == nil || c.ThreadID == nil || *c.ThreadID != "thr_ffffffff" {
		t.Fatalf("root-thread-wins consumer = %+v", c)
	}

	// (9) port falls back to first member with a port; label uses root port only.
	if c := consumerByID(got.Consumers, "pid:501"); c == nil || c.Label != "Dev server (2 processes)" || c.Port == nil || *c.Port != 5173 {
		t.Fatalf("port-fallback consumer = %+v port=%v", c, c.Port)
	}

	// Unknown kind passthrough.
	if c := consumerByID(got.Consumers, "pid:1200"); c == nil || string(c.Kind) != "weird-kind" || c.Label != "enigma" {
		t.Fatalf("unknown-kind consumer = %+v", c)
	}

	// (10) groupByThread: capped detail, max age, missing-title fallback.
	if len(got.Threads) == 0 || got.Threads[0].ID != "thread:thr_hhhhhhhh" {
		t.Fatalf("threads = %+v", got.Threads)
	}
	h := got.Threads[0]
	wantDetail := "tsc (build) 90.0 MB \u00b7 Test runner 85.0 MB \u00b7 Dev server on :3000 80.0 MB \u00b7 Headless browser 75.0 MB"
	if h.Detail != wantDetail {
		t.Fatalf("h detail = %q want %q", h.Detail, wantDetail)
	}
	if h.AgeSeconds != 999 {
		t.Fatalf("h age = %v want max 999", h.AgeSeconds)
	}
	if h.Label != "thr_hhhhhhhh" || h.ThreadTitle == nil || *h.ThreadTitle != "thr_hhhhhhhh" {
		t.Fatalf("h title fallback = label %q title %v", h.Label, h.ThreadTitle)
	}
	if h.ProcessCount != 6 {
		t.Fatalf("h processCount = %d want 6", h.ProcessCount)
	}

	// (11) byKind sums match the consumers exactly.
	sums := map[ProcessKind]KindTotal{}
	for _, c := range got.Consumers {
		s := sums[c.Kind]
		s.Kind = c.Kind
		s.Bytes += c.Bytes
		s.Count += c.ProcessCount
		sums[c.Kind] = s
	}
	if len(sums) != len(got.ByKind) {
		t.Fatalf("byKind kinds = %d want %d", len(got.ByKind), len(sums))
	}
	for _, kt := range got.ByKind {
		if sums[kt.Kind] != kt {
			t.Fatalf("byKind[%s] = %+v want %+v", kt.Kind, kt, sums[kt.Kind])
		}
	}
	// Sorted bytes descending.
	for i := 1; i < len(got.ByKind); i++ {
		if got.ByKind[i-1].Bytes < got.ByKind[i].Bytes {
			t.Fatalf("byKind not sorted desc at %d", i)
		}
	}
}

func TestGroupBadInputJSON(t *testing.T) {
	for _, bad := range []string{"{nope", "", "[1,2", "{\"rows\":}"} {
		if _, err := decodeGroupInput([]byte(bad)); err == nil {
			t.Errorf("decodeGroupInput(%q) succeeded, want error", bad)
		}
	}
}

func TestGroupEmptyInputYieldsEmptyArrays(t *testing.T) {
	got := computeGroup(nil, nil, nil)
	out, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	for _, frag := range []string{`"consumers":[]`, `"threads":[]`, `"byKind":[]`} {
		if !strings.Contains(s, frag) {
			t.Fatalf("empty output %s missing %s", s, frag)
		}
	}
}

// Group-level tie rounding: a consumer totaling exactly 100.5 MB renders
// "101 MB" in the thread detail (TS toFixed), not Go %f's half-even "100 MB".
func TestGroupThreadDetailTieRounding(t *testing.T) {
	tid := "thr_tie00001"
	rows := []ProcessRow{{
		PID: 2000, PPID: 1, RSSBytes: 105381888, AgeSeconds: 60, CPUPercent: 1,
		User: "u", Command: "tsc --noEmit", Name: "tsc", Kind: KindToolchain,
		ThreadID: &tid, Port: nil,
	}}
	got := computeGroup(rows, map[string]string{}, nil)
	if len(got.Threads) != 1 {
		t.Fatalf("threads = %+v", got.Threads)
	}
	if got.Threads[0].Detail != "tsc (build) 101 MB" {
		t.Fatalf("thread detail = %q want %q", got.Threads[0].Detail, "tsc (build) 101 MB")
	}
}

func TestGroupStdinLimit(t *testing.T) {
	old := groupStdinLimit
	defer func() { groupStdinLimit = old }()
	valid := []byte(`{"rows":[],"titles":{}}`)
	groupStdinLimit = int64(len(valid))
	// At the limit: reads fine.
	data, err := readGroupInput(bytes.NewReader(valid))
	if err != nil || !bytes.Equal(data, valid) {
		t.Fatalf("at-limit read = %q err=%v", data, err)
	}
	// Over the limit: clean error, no data returned.
	over := append(append([]byte{}, valid...), ' ')
	if _, err := readGroupInput(bytes.NewReader(over)); err == nil {
		t.Fatal("over-limit read succeeded, want error")
	}
	// Truncated input under the limit: reads, then JSON decode errors.
	truncated := valid[:10]
	data, err = readGroupInput(bytes.NewReader(truncated))
	if err != nil {
		t.Fatalf("truncated read err = %v", err)
	}
	if _, err := decodeGroupInput(data); err == nil {
		t.Fatal("truncated decode succeeded, want error")
	}
}

func deepChainRows(n int, reverse bool) []ProcessRow {
	rows := make([]ProcessRow, 0, n)
	for i := 0; i < n; i++ {
		pid := 1000 + i
		ppid := 1
		if i > 0 {
			ppid = pid - 1
		}
		tid := "thr_deepchain"
		rows = append(rows, ProcessRow{
			PID: pid, PPID: ppid, RSSBytes: 1048576, AgeSeconds: float64(i),
			CPUPercent: 0.5, User: "u", Command: "node worker", Name: "node",
			Kind: KindOther, ThreadID: &tid, Port: nil,
		})
	}
	if reverse {
		for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
			rows[i], rows[j] = rows[j], rows[i]
		}
	}
	return rows
}

// 200-deep chain against the TS-generated expected output (captured from
// lib/procs.ts groupConsumers/groupByThread/totalsByKind on these rows:
// one consumer pid:1000, 200 processes, 209715200 bytes, cpuPercent 100,
// thread detail "node (200 processes) 200 MB", byKind other 209715200/200).
func TestGroupDeepChain200MatchesTSExpected(t *testing.T) {
	got := computeGroup(deepChainRows(200, false), map[string]string{"thr_deepchain": "Deep chain thread"}, nil)
	if len(got.Consumers) != 1 {
		t.Fatalf("consumers = %+v", got.Consumers)
	}
	c := got.Consumers[0]
	wantPids := make([]int, 200)
	for i := range wantPids {
		wantPids[i] = 1000 + i
	}
	if c.ID != "pid:1000" || c.Label != "node (200 processes)" || c.Bytes != 209715200 ||
		c.ProcessCount != 200 || c.RootPid != 1000 || c.ParentPid != 1 ||
		c.AgeSeconds != 0 || c.CPUPercent != 100 || !reflect.DeepEqual(c.Pids, wantPids) {
		t.Fatalf("deep consumer = %+v", c)
	}
	if len(got.Threads) != 1 || got.Threads[0].Detail != "node (200 processes) 200 MB" {
		t.Fatalf("deep threads = %+v", got.Threads)
	}
	if len(got.ByKind) != 1 || got.ByKind[0].Kind != KindOther || got.ByKind[0].Bytes != 209715200 || got.ByKind[0].Count != 200 {
		t.Fatalf("deep byKind = %+v", got.ByKind)
	}
}

func TestGroupDeepChain5000Fast(t *testing.T) {
	start := time.Now()
	got := computeGroup(deepChainRows(5000, true), map[string]string{}, nil)
	elapsed := time.Since(start)
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("5000-deep chain took %v, want < 500ms", elapsed)
	}
	if len(got.Consumers) != 1 || got.Consumers[0].RootPid != 1000 || got.Consumers[0].ProcessCount != 5000 {
		t.Fatalf("5000-deep consumers = %+v", got.Consumers)
	}
	t.Logf("5000-deep chain elapsed %v", elapsed)
}

// Cycle rotation semantics must survive memoization: for the 3-cycle
// 3100->3101->3102->3100 (ppid direction), TS rootOf gives
// 3100->3102, 3101->3100, 3102->3101, and a feeder into 3100 joins 3102.
// Self-parent returns itself. Checked in both input orders so neither
// walk ordering can poison the other through the cache.
func TestGroupCycleRotationAndSelfParent(t *testing.T) {
	mk := func(pid, ppid int) ProcessRow {
		return ProcessRow{PID: pid, PPID: ppid, RSSBytes: 41943040, AgeSeconds: 60,
			User: "u", Command: "cargo build", Name: "cargo", Kind: KindToolchain}
	}
	orders := [][]ProcessRow{
		{mk(3099, 3100), mk(3100, 3101), mk(3101, 3102), mk(3102, 3100)},
		{mk(3101, 3102), mk(3102, 3100), mk(3100, 3101), mk(3099, 3100)},
	}
	for _, rows := range orders {
		got := computeGroup(rows, nil, nil)
		c3102 := consumerByID(got.Consumers, "pid:3102")
		if c3102 == nil || c3102.ProcessCount != 2 {
			t.Fatalf("cycle feeder consumer pid:3102 = %+v (all %+v)", c3102, got.Consumers)
		}
		foundFeeder := false
		for _, p := range c3102.Pids {
			if p == 3099 {
				foundFeeder = true
			}
		}
		if !foundFeeder {
			t.Fatalf("pid:3102 pids = %v, want feeder 3099 member", c3102.Pids)
		}
		if c := consumerByID(got.Consumers, "pid:3100"); c == nil || c.ProcessCount != 1 {
			t.Fatalf("cycle pid:3100 = %+v", c)
		}
		if c := consumerByID(got.Consumers, "pid:3101"); c == nil || c.ProcessCount != 1 {
			t.Fatalf("cycle pid:3101 = %+v", c)
		}
	}
	self := computeGroup([]ProcessRow{mk(3200, 3200)}, nil, nil)
	if c := consumerByID(self.Consumers, "pid:3200"); c == nil || c.ProcessCount != 1 {
		t.Fatalf("self-parent consumer = %+v", self.Consumers)
	}
}

// Saturating sums: crafted MaxInt64 rows must saturate, never wrap negative.
func TestGroupSaturatingByteSums(t *testing.T) {
	rows := []ProcessRow{
		{PID: 4000, PPID: 1, RSSBytes: math.MaxInt64, AgeSeconds: 1, User: "u", Command: "root", Name: "root", Kind: KindOther},
		{PID: 4001, PPID: 4000, RSSBytes: math.MaxInt64, AgeSeconds: 1, User: "u", Command: "child", Name: "child", Kind: KindOther},
	}
	got := computeGroup(rows, nil, nil)
	if len(got.Consumers) != 1 || got.Consumers[0].Bytes != math.MaxInt64 {
		t.Fatalf("saturating consumer = %+v", got.Consumers)
	}
	if len(got.ByKind) != 1 || got.ByKind[0].Bytes != math.MaxInt64 {
		t.Fatalf("saturating byKind = %+v", got.ByKind)
	}
}

func TestGroupMinBytesOption(t *testing.T) {
	// A caller-supplied minBytes replaces the 32 MiB default exactly like
	// options.minBytes in lib/procs.ts (259): at 1 byte the below-boundary
	// row joins the output.
	in, _ := loadGroupFixture(t)
	one := int64(1)
	got := computeGroup(in.Rows, in.Titles, &one)
	if consumerByID(got.Consumers, "pid:801") == nil {
		t.Fatal("minBytes=1 should include pid:801 group")
	}
}
