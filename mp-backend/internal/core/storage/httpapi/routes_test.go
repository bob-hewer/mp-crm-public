package httpapi

import "testing"

// Storage must not claim neighboring integration or administrative endpoints.
// A malformed transfer ID is an unknown route, independently of credentials.
func TestStorageRouteBoundaries(t *testing.T) {
	const id = "4e33dc26-f4ce-4444-bad7-0abe09d45ce1"
	public := Public{}
	admin := Admin{}
	for _, tt := range []struct{ path, versioned, browser string }{
		{"/storage/files", "POST", ""}, {"/storage/logs/" + id, "GET", ""}, {"/storage/files/", "", ""}, {"/storage/unknown", "", ""}, {"/storage/files/bad-id", "", ""}, {"/storage/files/" + id + "/other", "", ""},
		{"/admin/storage/folders/list", "", "POST"}, {"/admin/storage/folders/create", "", "POST"}, {"/admin/storage/folders/list/", "", ""}, {"/admin/storage/folders/other", "", ""}, {"/storage/folders/list", "", ""},
		{"/admin/storage/connections/local/status", "", "GET"}, {"/admin/storage/connections/" + id + "/status", "", "GET"},
		{"/admin/storage/connections/invalid/status", "", ""}, {"/admin/storage/connections/" + id + "/status/", "", ""},
		{"/admin/storage/status", "", "GET"}, {"/admin/storage/connections", "", "GET, POST"}, {"/admin/storage/connections/local", "", "DELETE"}, {"/admin/storage/connections/" + id + "/credentials", "", "PUT"}, {"/admin/storage/connections/local/credentials", "", ""}, {"/admin/storage/assignments", "", "GET"}, {"/admin/storage/assignments/backups", "", "PUT"}, {"/admin/storage/assignments/unknown", "", ""},
	} {
		t.Run(tt.path, func(t *testing.T) {
			method, action, ok := public.Match(tt.path, PublicResponses{})
			if method != tt.versioned || ok != (tt.versioned != "") || (action != nil) != ok {
				t.Errorf("integration method=%q matched=%t", method, ok)
			}
			method, action, ok = admin.Match(tt.path)
			if method != tt.browser || ok != (tt.browser != "") || (action != nil) != ok {
				t.Errorf("browser method=%q matched=%t", method, ok)
			}
		})
	}
}
