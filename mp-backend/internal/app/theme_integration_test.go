package app

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	"mpcrm/internal/core/preferences"
)

func testBrowserThemes(t *testing.T, admin, member browserIAMClient) {
	const (
		path   = "/api/web/theme"
		shared = "/api/web/admin/theme"
		own    = path + "/preferences"
	)
	var a, b struct{ CSRFToken string }
	admin.call("GET", "/api/web/iam/session", "", nil, 200, &a)
	member.call("GET", "/api/web/iam/session", "", nil, 200, &b)
	type state struct {
		Theme struct {
			FormatVersion, Revision int
			Values                  map[string]json.RawMessage
		}
		Personal struct {
			Revision int
			Values   map[string]json.RawMessage
		}
		CanManage bool
	}
	var initial state
	admin.call("GET", path, "", nil, 200, &initial)
	if !initial.CanManage || initial.Theme.FormatVersion != 1 || initial.Theme.Revision != 0 || initial.Personal.Revision != 0 || initial.Theme.Values == nil || initial.Personal.Values == nil {
		t.Fatal(initial)
	}
	admin.call("GET", path+"?userId=other", "", nil, 400, nil)
	admin.call("GET", "/api/v1/theme", "", nil, 404, nil)
	defaults := []byte(`{"formatVersion":1,"revision":0,"values":{"mode":"system","light.colors.surface":{"tone":"gray","shade":200},"dark.x":null}}`)
	admin.call("PUT", shared, "", defaults, 403, nil)
	member.call("PUT", shared, b.CSRFToken, defaults, 403, nil)
	for _, bad := range []string{
		`{"revision":0,"values":{}}`,
		`{"formatVersion":0,"revision":0,"values":{}}`,
		`{"formatVersion":1,"revision":0,"values":{"bad..key":1}}`,
		`{"formatVersion":1,"revision":0,"values":{"mode":1,"mode":2}}`,
		`{"formatVersion":1,"revision":0,"values":null}`,
		`{"formatVersion":1,"revision":0,"values":{},"overridable":[]}`,
	} {
		admin.call("PUT", shared, a.CSRFToken, []byte(bad), 400, nil)
	}
	admin.call("PUT", shared, a.CSRFToken, []byte(`{"formatVersion":1,"revision":0,"values":{"big":"`+strings.Repeat("x", 1<<20)+`"}}`), 413, nil)
	var saved state
	first := watchWorkspace(t, admin)
	second := watchWorkspace(t, member)
	tab := watchWorkspace(t, member)
	admin.call("PUT", shared, a.CSRFToken, defaults, 200, &saved)
	first("update", "theme")
	second("update", "theme")
	tab("update", "theme")
	if saved.Theme.Revision != 1 || string(saved.Theme.Values["dark.x"]) != "null" {
		t.Fatal(saved)
	}
	var conflict struct{ Error string }
	admin.call("PUT", shared, a.CSRFToken, defaults, 409, &conflict)
	if conflict.Error != "theme_conflict" {
		t.Fatal(conflict)
	}
	member.call("PUT", own, b.CSRFToken, []byte(`{"themeRevision":0,"revision":0,"values":{}}`), 409, nil)
	member.call("PUT", own, b.CSRFToken, []byte(`{"themeRevision":1,"revision":0,"values":{},"userId":"someone"}`), 400, nil)
	personal := []byte(`{"themeRevision":1,"revision":0,"values":{"mode":"dark","font.size":14}}`)
	var edited state
	member.call("PUT", own, b.CSRFToken, personal, 200, &edited)
	second("update", "theme")
	tab("update", "theme")
	if edited.CanManage || edited.Personal.Revision != 1 || string(edited.Personal.Values["mode"]) != `"dark"` || string(edited.Theme.Values["mode"]) != `"system"` {
		t.Fatal(edited)
	}
	member.call("PUT", own, b.CSRFToken, personal, 409, nil)
	var other state
	admin.call("GET", path, "", nil, 200, &other)
	if !other.CanManage || len(other.Personal.Values) != 0 || other.Personal.Revision != 0 {
		t.Fatal(other)
	}
	admin.call("PUT", shared, a.CSRFToken, []byte(`{"formatVersion":1,"revision":1,"values":{}}`), 200, nil)
	first("update", "theme")
	second("update", "theme")
	tab("update", "theme")
	var read state
	member.call("GET", path, "", nil, 200, &read)
	if read.CanManage || len(read.Theme.Values) != 0 || read.Theme.Revision != 2 || string(read.Personal.Values["font.size"]) != "14" {
		t.Fatal(read)
	}
	var reset state
	member.call("PUT", own, b.CSRFToken, []byte(`{"themeRevision":2,"revision":1,"values":{}}`), 200, &reset)
	second("update", "theme")
	tab("update", "theme")
	if reset.Personal.Revision != 2 || len(reset.Personal.Values) != 0 {
		t.Fatal(reset)
	}

	// Workspace defaults are independent of theme and belong to the instance.
	const workspace = "/api/web/workspace"
	const settings = "/api/web/admin/workspace"
	locale := []byte(`{"formatVersion":1,"revision":0,"values":{"defaultCountry":"RU","firstDayOfWeek":"sunday","calendarTiming":[10,50]}}`)
	member.call("PUT", settings, b.CSRFToken, locale, 403, nil)
	admin.call("PUT", settings, a.CSRFToken, locale, 200, nil)
	first("update", "workspace")
	second("update", "workspace")
	tab("update", "workspace")
	change := []byte(`{"workspaceRevision":1,"revision":0,"values":{"kanbanColumnWidth":320,"firstDayOfWeek":"monday","taskNavigation":{"weekStart":"today",
		"personal":[{"kind":"folder","id":"76abe75d-d8ca-4283-ac53-f52b5c1dfa4d","parentId":null,"label":"Studio"},
		{"kind":"list","id":"7e781ae8-c966-4efe-a273-ff8deaf3b442","parentId":"76abe75d-d8ca-4283-ac53-f52b5c1dfa4d"}]}}}`)
	member.call("PUT", workspace+"/preferences", b.CSRFToken, change, 200, nil)
	second("update", "workspace")
	tab("update", "workspace")
	member.call("PUT", workspace+"/preferences", b.CSRFToken, change, 409, nil)
	var prefs struct {
		Workspace struct {
			Values struct {
				DefaultCountry string
				FirstDayOfWeek string
				CalendarTiming []int
			}
		}
		Personal struct {
			Values struct {
				KanbanColumnWidth int
				FirstDayOfWeek    string
				TaskNavigation    struct {
					WeekStart string
					Personal  []struct{ ID, ParentID, Label string }
				}
			}
		}
	}
	member.call("GET", workspace, "", nil, 200, &prefs)
	if prefs.Workspace.Values.DefaultCountry != "RU" || prefs.Personal.Values.KanbanColumnWidth != 320 ||
		prefs.Workspace.Values.FirstDayOfWeek != "sunday" || prefs.Personal.Values.FirstDayOfWeek != "monday" ||
		prefs.Personal.Values.TaskNavigation.WeekStart != "today" {
		t.Fatal(prefs)
	}
	if pair := prefs.Workspace.Values.CalendarTiming; len(pair) != 2 || pair[0] != 10 || pair[1] != 50 {
		t.Fatal("shared calendar resize step and default duration", pair)
	}
	rows := prefs.Personal.Values.TaskNavigation.Personal
	if len(rows) != 2 || rows[0].Label != "Studio" || rows[1].ParentID != rows[0].ID {
		t.Fatal("personal task placement", rows)
	}
	var owner struct{ Personal preferences.Personal }
	admin.call("GET", workspace, "", nil, 200, &owner)
	if owner.Personal.Values["taskNavigation"] != nil {
		t.Fatal("another user's task menu was returned to an administrator")
	}
}

func testBrowserTimeZones(t *testing.T, admin, member browserIAMClient, adminLogin, memberLogin []byte) {
	const (
		iam    = "/api/web/iam/"
		path   = "/api/web/workspace"
		shared = "/api/web/admin/workspace"
		own    = path + "/preferences"
	)
	type state struct {
		Workspace preferences.Defaults
		Personal  preferences.Personal
		CanManage bool
	}
	type session struct{ CSRFToken string }
	var a, b session
	admin.call("GET", iam+"session", "", nil, 200, &a)
	member.call("GET", iam+"session", "", nil, 200, &b)
	signInAgain := func(browser browserIAMClient, current *session, login []byte) {
		t.Helper()
		browser.call("POST", iam+"logout", current.CSRFToken, nil, 204, nil)
		browser.call("GET", path, "", nil, 401, nil)
		var challenge session
		browser.call("POST", iam+"login/challenge", "", nil, 200, &challenge)
		browser.call("POST", iam+"login", challenge.CSRFToken, login, 200, current)
	}
	read := func(browser browserIAMClient) state {
		t.Helper()
		var result state
		browser.call("GET", path, "", nil, 200, &result)
		return result
	}
	save := func(browser browserIAMClient, current session, target, zone string, want int) {
		t.Helper()
		base := read(browser)
		values := base.Workspace.Values
		var change any = base.Workspace
		if target == own {
			values = base.Personal.Values
			change = struct {
				preferences.Personal
				WorkspaceRevision int64 `json:"workspaceRevision"`
			}{base.Personal, base.Workspace.Revision}
		}
		if zone == "" {
			delete(values, "timeZone")
		} else {
			values["timeZone"], _ = json.Marshal(zone)
		}
		body, err := json.Marshal(change)
		if err != nil {
			t.Fatal(err)
		}
		browser.call("PUT", target, current.CSRFToken, body, want, nil)
	}
	check := func(defaultZone, adminZone, memberZone string) {
		t.Helper()
		for _, item := range []struct {
			browser   browserIAMClient
			canManage bool
			override  string
		}{{admin, true, adminZone}, {member, false, memberZone}} {
			snapshot := read(item.browser)
			want := ""
			if item.override != "" {
				want = strconv.Quote(item.override)
			}
			shared, own := string(snapshot.Workspace.Values["timeZone"]), string(snapshot.Personal.Values["timeZone"])
			if snapshot.CanManage != item.canManage || shared != strconv.Quote(defaultZone) || own != want {
				t.Fatalf("canManage=%v: unexpected workspace=%s, personal=%s", snapshot.CanManage, shared, own)
			}
		}
	}
	save(admin, a, shared, "Europe/Moscow", 200)
	save(member, b, shared, "UTC", 403)
	check("Europe/Moscow", "", "")
	save(admin, a, own, "Europe/Berlin", 200)
	save(admin, a, shared, "Asia/Tokyo", 200)
	check("Asia/Tokyo", "Europe/Berlin", "")
	signInAgain(admin, &a, adminLogin)
	signInAgain(member, &b, memberLogin)
	check("Asia/Tokyo", "Europe/Berlin", "")
	save(member, b, own, "UTC", 200)
	save(admin, a, own, "", 200)
	check("Asia/Tokyo", "", "UTC")
	save(admin, a, shared, "Europe/Moscow", 200)
	signInAgain(admin, &a, adminLogin)
	signInAgain(member, &b, memberLogin)
	check("Europe/Moscow", "", "UTC")
}
