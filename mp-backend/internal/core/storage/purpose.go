// Package storage defines the logical file namespaces shared by IAM, adapters
// and the transfer service. Each namespace has independent assignments and ACLs.
package storage

const (
	Files   = "files"
	Backups = "backups"
	Logs    = "logs"
)

func ValidPurpose(purpose string) bool {
	return purpose == Files || purpose == Backups || purpose == Logs
}
func Purposes() [3]string { return [3]string{Files, Backups, Logs} }
