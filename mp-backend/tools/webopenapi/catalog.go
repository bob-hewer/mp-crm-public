package main

// Browser-only operations complement the shared record contract. A blank body
// name means no request body. Other names refer to the request schema.
type endpoint struct{ method, path, summary, status, body string }

var browserOperations = []endpoint{
	{"GET", "/theme", "Read instance theme and current account overrides", "200", ""},
	{"PUT", "/admin/theme", "Replace instance theme as administrator", "200", "ThemeDefaults"},
	{"PUT", "/theme/preferences", "Replace current account overrides at observed revisions", "200", "ThemeChange"},
	{"GET", "/iam/auth", "Get browser entry state", "200", ""},
	{"GET", "/iam/register", "Check first administrator registration availability", "200", ""},
	{"POST", "/iam/register", "Register an account and sign in separately", "201", "Registration"},
	{"POST", "/iam/invitations/preview", "Read the identifier fixed by an invitation without redeeming it", "200", "InvitationPreviewRequest"},
	{"POST", "/iam/login/challenge", "Issue a one-use login challenge", "200", ""},
	{"POST", "/iam/login", "Sign in with a login or email and the login challenge", "200", "Login"},
	{"GET", "/iam/session", "Read the current session", "200", ""},
	{"POST", "/iam/logout", "Revoke the current session", "204", ""},
	{"POST", "/admin/iam/login-ip/reset", "Clear login restrictions for an IP address", "204", "IPReset"},
	{"GET", "/admin/metadata", "Read metadata manager view and revision", "200", ""},
	{"POST", "/admin/metadata", "Publish an object batch at the observed revision", "200", "Publication"},
	{"GET", "/admin/acl/roles/{key}", "Read a role definition and revision", "200", ""},
	{"PUT", "/admin/acl/roles/{key}", "Save a role definition at the observed revision", "204", "RoleDefinition"},
	{"GET", "/admin/acl/{object}", "Read object policy and revision", "200", ""},
	{"PUT", "/admin/acl/{object}", "Replace the object policy at the observed revision", "204", "ObjectPolicy"},
	{"POST", "/admin/api-keys", "Issue an API key", "201", "KeyRequest"},
	{"POST", "/admin/api-keys/{id}/rotate", "Replace the secret of an active API key", "200", ""},
	{"DELETE", "/admin/api-keys/{id}", "Revoke an API key", "204", ""},
	{"POST", "/admin/storage/folders/list", "Browse cloud folders before saving a connection", "200", "StorageFolderList"},
	{"POST", "/admin/storage/folders/create", "Create a folder in the selected cloud parent", "201", "StorageFolderCreate"},
	{"GET", "/admin/storage/connections", "List storage connections", "200", ""},
	{"POST", "/admin/storage/connections", "Create a storage connection", "201", "StorageConnectionInput"},
	{"DELETE", "/admin/storage/connections/{id}", "Remove an unused storage connection", "204", ""},
	{"PUT", "/admin/storage/connections/{id}/credentials", "Replace storage credentials", "204", "StorageCredentials"},
	{"GET", "/admin/storage/assignments", "List storage assignments", "200", ""},
	{"PUT", "/admin/storage/assignments/{purpose}", "Assign storage for a purpose", "204", "StorageSelection"},
	{"GET", "/admin/jobs/groups", "List job groups", "200", ""},
	{"PUT", "/admin/jobs/groups/{group}", "Update job group settings", "204", "JobGroupSettings"},
	{"POST", "/admin/jobs/groups/{group}/queues", "Add a job queue", "201", ""},
	{"GET", "/admin/jobs/queues", "List job queues", "200", ""},
	{"GET", "/admin/jobs/statistics", "Read job statistics", "200", ""},
	{"GET", "/admin/jobs/runs", "List job runs", "200", ""},
	{"GET", "/admin/jobs/schedules", "List job schedules", "200", ""},
	{"POST", "/admin/jobs/schedules", "Create a job schedule", "201", "JobScheduleInput"},
	{"PUT", "/admin/jobs/schedules/{id}", "Replace a job schedule", "200", "JobScheduleInput"},
	{"DELETE", "/admin/jobs/schedules/{id}", "Delete a job schedule", "204", ""},
	{"POST", attachmentTreePath, "Browse one level of a record's attachment tree", "200", "AttachmentTreeQuery"},
	{"GET", "/records/{object}/conflicts", "List ambiguous integration submissions as administrator", "200", ""},
	{"POST", "/records/{object}/conflicts/{id}/resolve", "Resolve an open integration conflict with an explicit target patch as administrator", "200", "ResolveConflict"},
	{"POST", "/jobs/imports/preview", "Inspect CSV or XLSX columns and validate an optional mapping", "200", "SheetPreviewForm"},
	{"POST", "/jobs/imports/apply", "Apply an approved worksheet as a create-only import", "202", "SheetApplyForm"},
	{"POST", "/jobs/exports/file", "Queue a CSV or XLSX export of a frozen record selection", "202", "SheetExport"},
	{"GET", "/jobs/{id}/file", "Download the authorized worksheet after success", "200", ""},
	{"POST", "/jobs/imports", "Queue a record import", "202", "ImportInput"},
	{"POST", "/jobs/exports", "Queue a record export", "202", "ExportInput"},
	{"GET", "/jobs", "List the caller's bulk jobs", "200", ""},
	{"DELETE", "/jobs/{id}", "Cancel your pending or running job after the last committed page", "200", ""},
	{"GET", "/jobs/{id}", "Read the caller's job", "200", ""},
	{"GET", "/jobs/{id}/result", "Read a page of job results", "200", ""},
}

func avatarEndpoints() []endpoint {
	return []endpoint{
		{"GET", "/profile/avatar", "Read your current avatar", "200", ""},
		{"GET", "/profile/avatar/{id}", "Read a visible user's avatar", "200", ""},
		{"PUT", "/profile/avatar", "Bind the returned image value to your profile", "204", "ProfileAvatar"},
		{"DELETE", "/profile/avatar", "Remove your avatar", "204", ""},
	}
}
