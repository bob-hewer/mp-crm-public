package bulk

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/transform"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

const maxSheetColumns = 512

type SheetMapping struct {
	Column   int       `json:"column"`
	Field    string    `json:"field"`
	Target   string    `json:"target,omitempty"`
	NewField *NewField `json:"newField,omitempty"`
}

type NewField struct {
	Type  string `json:"type"`
	Label string `json:"label"`
}

// SheetInput contains no identity or permission flags. SkipAutomations requires
// a separate live administrator check, both on submission and on every page.
type SheetInput struct {
	date1904        bool
	Object          string         `json:"object"`
	Format          string         `json:"format"`
	Legacy          bool           `json:"legacy,omitempty"`
	Encoding        string         `json:"encoding,omitempty"`
	Delimiter       string         `json:"delimiter,omitempty"`
	TimeZone        string         `json:"timeZone,omitempty"`
	BatchSize       int            `json:"batchSize,omitempty"`
	SkipAutomations bool           `json:"skipAutomations,omitempty"`
	Mapping         []SheetMapping `json:"mapping,omitempty"`
	Digest          string         `json:"digest,omitempty"`
}

// Validate UTF-8 before parsing any CSV record. Only the explicit legacy
// adapter supports the old browser's Windows-1251 fallback.
func csvReader(file *os.File, opts SheetInput) (*csv.Reader, error) {
	var r io.Reader = file
	if opts.Legacy && opts.Encoding == "" {
		b := bufio.NewReader(file)
		for {
			rn, n, err := b.ReadRune()
			if err == io.EOF {
				break
			}
			if err != nil {
				return nil, err
			}
			if rn == utf8.RuneError && n == 1 {
				opts.Encoding = "windows-1251"
				break
			}
		}
		if _, err := file.Seek(0, 0); err != nil {
			return nil, err
		}
	}
	switch opts.Encoding {
	case "windows-1251":
		if !opts.Legacy {
			return nil, jobs.ErrInvalid
		}
		r = transform.NewReader(file, charmap.Windows1251.NewDecoder())
	case "", "utf-8":
	default:
		return nil, jobs.ErrInvalid
	}
	b := bufio.NewReaderSize(r, 64<<10)
	if header, _ := b.Peek(3); bytes.Equal(header, []byte("\ufeff")) {
		_, _ = b.Discard(3)
	}
	c := csv.NewReader(b)
	c.FieldsPerRecord = -1
	switch opts.Delimiter {
	case "":
		c.Comma = ';'
	case ";", ",", "\t":
		c.Comma = rune(opts.Delimiter[0])
	default:
		return nil, jobs.ErrInvalid
	}
	return c, nil
}

// Excelize.OpenFile reads ZIP entries by offset and spills large sheet XML
// to disk. OpenReader would first allocate the entire upload in memory.
func readSheet(ctx context.Context, input io.Reader, opts *SheetInput, accept func([]string) error) error {
	file, err := os.CreateTemp("", "mpcrm-sheet-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	size, err := io.Copy(file, io.LimitReader(input, MaxStreamBytes+1))
	if err != nil {
		return err
	}
	if size > MaxStreamBytes {
		return ErrTooLarge
	}
	if _, err = file.Seek(0, 0); err != nil {
		return err
	}
	count, width, total := 0, 0, 0
	consume := func(row []string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if len(row) > maxSheetColumns || count > records.SelectionLimit {
			return ErrTooLarge
		}
		n := 0
		for i, s := range row {
			if count == 0 {
				row[i] = strings.TrimSpace(s)
				if row[i] == "" {
					return jobs.ErrInvalid
				}
			}
			if !utf8.ValidString(s) || strings.ContainsRune(s, 0) {
				return jobs.ErrInvalid
			}
			n += len(s) + 1
		}
		total += n
		if n > MaxBytes || total > MaxStreamBytes {
			return ErrTooLarge
		}
		if count == 0 {
			width = len(row)
		}
		if len(row) > width || width == 0 {
			return jobs.ErrInvalid
		}
		for len(row) < width {
			row = append(row, "")
		}
		count++
		return accept(row)
	}
	switch opts.Format {
	case "csv":
		r, err := csvReader(file, *opts)
		if err != nil {
			return err
		}
		for {
			row, err := r.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return jobs.ErrInvalid
			}
			if err = consume(row); err != nil {
				return err
			}
		}
	case "xlsx":
		if opts.Encoding != "" || opts.Delimiter != "" {
			return jobs.ErrInvalid
		}
		book, err := excelize.OpenFile(file.Name(), excelize.Options{RawCellValue: true, UnzipSizeLimit: 4 * MaxStreamBytes, UnzipXMLSizeLimit: 8 << 20})
		if err != nil {
			return jobs.ErrInvalid
		}
		defer book.Close()
		props, err := book.GetWorkbookProps()
		if err != nil {
			return jobs.ErrInvalid
		}
		opts.date1904 = props.Date1904 != nil && *props.Date1904
		sheet := book.GetSheetName(0)
		if sheet == "" {
			return jobs.ErrInvalid
		}
		if err = validateSheetCells(ctx, file, size, book); err != nil {
			return err
		}
		rows, err := book.Rows(sheet)
		if err != nil {
			return jobs.ErrInvalid
		}
		defer rows.Close()
		for rows.Next() {
			if err := ctx.Err(); err != nil {
				return err
			}
			row, err := rows.Columns(excelize.Options{RawCellValue: true})
			if err != nil {
				return jobs.ErrInvalid
			}
			if len(row) == 0 {
				continue
			}
			if err = consume(row); err != nil {
				return err
			}
		}
		if rows.Error() != nil {
			return jobs.ErrInvalid
		}
	default:
		return jobs.ErrInvalid
	}
	if count < 2 {
		return jobs.ErrInvalid
	}
	return nil
}

// Always write untrusted cells as text. CSV applications otherwise interpret
// formula prefixes even when the value has been quoted by encoding/csv.
func writeSheet(dst io.Writer, format string, emit func(func([]string) error) error) error {
	switch format {
	case "csv":
		if _, err := io.WriteString(dst, "\ufeff"); err != nil {
			return err
		}
		w := csv.NewWriter(dst)
		w.Comma = ';'
		w.UseCRLF = true
		if err := emit(func(row []string) error {
			for i, v := range row {
				if len(v) > 0 && strings.ContainsAny(v[:1], "=+-@\t\r\n") {
					row[i] = "'" + v
				}
			}
			return w.Write(row)
		}); err != nil {
			return err
		}
		w.Flush()
		return w.Error()
	case "xlsx":
		book := excelize.NewFile()
		defer book.Close()
		w, err := book.NewStreamWriter(book.GetSheetName(0))
		if err != nil {
			return err
		}
		n := 0
		if err = emit(func(row []string) error {
			n++
			if n > excelize.TotalRows {
				return ErrTooLarge
			}
			values := make([]any, len(row))
			for i, v := range row {
				if utf8.RuneCountInString(v) > excelize.TotalCellChars {
					return ErrTooLarge
				}
				values[i] = v
			}
			return w.SetRow("A"+strconv.Itoa(n), values)
		}); err != nil {
			return err
		}
		if err = w.Flush(); err != nil {
			return err
		}
		// File.Write normally buffers the final ZIP, even for streamed sheets.
		// Direct each member to the private output as it is compressed.
		book.SetZipWriter(func(io.Writer) excelize.ZipWriter { return zip.NewWriter(dst) })
		return book.Write(io.Discard)
	}
	return jobs.ErrInvalid
}
