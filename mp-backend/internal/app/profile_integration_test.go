package app

import (
	"crypto/rand"
	"encoding/json"
	"net/url"
	"testing"
	"time"

	"mpcrm/internal/iam"
)

func testBrowserProfiles(t *testing.T, admin, member browserIAMClient) {
	t.Helper()
	const profile = "/api/web/profile"
	const invitations = "/api/web/admin/iam/invitations"
	var administrator, ordinary struct{ SubjectID, CSRFToken string }
	admin.call("GET", "/api/web/iam/session", "", nil, 200, &administrator)
	member.call("GET", "/api/web/iam/session", "", nil, 200, &ordinary)
	var self iam.Profile
	member.call("GET", profile, "", nil, 200, &self)
	if self.SubjectID != ordinary.SubjectID || self.SubjectID == administrator.SubjectID || self.Version < 1 || self.Login == "" {
		t.Fatal("unexpected profile")
	}
	body, _ := json.Marshal(iam.ProfileChange{Name: "Author", Version: self.Version})
	member.call("PUT", profile, "", body, 403, nil)
	member.call("PUT", profile, ordinary.CSRFToken, []byte(`{"name":"Oops","login":"changedaccount","version":1}`), 400, nil)
	var updated iam.Profile
	tab := watchWorkspace(t, member)
	member.call("PUT", profile, ordinary.CSRFToken, body, 200, &updated)
	tab("update", "profile")
	if updated.Name != "Author" || updated.Login != self.Login || updated.Version != self.Version+1 {
		t.Fatal("profile was not updated")
	}
	member.call("PUT", profile, ordinary.CSRFToken, body, 409, nil)
	data := []byte(`{"login":" NewColleague "}`)
	member.call("POST", invitations, ordinary.CSRFToken, data, 403, nil)
	admin.call("POST", invitations, "", data, 403, nil)
	admin.call("POST", invitations, administrator.CSRFToken, []byte(`{"login":"newcolleague","administrator":true}`), 400, nil)
	var issued struct {
		Login, URL string
		ExpiresAt  time.Time
	}
	admin.call("POST", invitations, administrator.CSRFToken, data, 201, &issued)
	link, err := url.Parse(issued.URL)
	if err != nil || link.Scheme+"://"+link.Host != admin.origin || link.Path != "/register" || link.RawQuery != "" || issued.Login != "newcolleague" || !issued.ExpiresAt.After(time.Now()) {
		t.Fatal("invalid invitation link")
	}
	fragment, err := url.ParseQuery(link.Fragment)
	if err != nil || fragment.Get("invitationKey") == "" {
		t.Fatal("missing invitation key")
	}
	redeem, _ := json.Marshal(map[string]string{"login": issued.Login, "invitationKey": fragment.Get("invitationKey"), "password": rand.Text()})
	member.call("POST", "/api/web/iam/register", "", redeem, 201, nil)
	member.call("POST", "/api/web/iam/register", "", redeem, 403, nil)
	admin.call("POST", invitations, administrator.CSRFToken, data, 409, nil)
}
