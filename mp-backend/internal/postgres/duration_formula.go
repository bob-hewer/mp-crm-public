package postgres

// Duration fields use integer seconds, not PostgreSQL calendar intervals.
func durationCallSQL(values []string) string {
	seconds := "((" + values[0] + ")::numeric * CASE (" + values[1] + ") WHEN 's' THEN 1 WHEN 'm' THEN 60 WHEN 'H' THEN 3600 WHEN 'D' THEN 86400 WHEN 'W' THEN 604800 ELSE NULL END)"
	return "(CASE WHEN " + seconds + " BETWEEN 0 AND 315576000 AND " + seconds + " = trunc(" + seconds + ") THEN (" + seconds + ")::bigint ELSE NULL END)"
}
