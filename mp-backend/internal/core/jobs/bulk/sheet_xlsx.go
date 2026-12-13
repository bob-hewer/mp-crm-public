package bulk

import (
	"archive/zip"
	"context"
	"encoding/xml"
	"io"
	"os"
	"path"
	"strings"

	"github.com/xuri/excelize/v2"

	"mpcrm/internal/core/jobs"
)

// Excelize.Rows exposes an empty string for a formula without a cached
// result. The legacy reader rejected those cells and Excel error values.
// Check the first sheet as a stream, before accepting any rows, without
// loading every cell through the random-access workbook API.
func validateSheetCells(ctx context.Context, file *os.File, size int64, book *excelize.File) error {
	if book.WorkBook == nil || len(book.WorkBook.Sheets.Sheet) == 0 {
		return jobs.ErrInvalid
	}
	id := book.WorkBook.Sheets.Sheet[0].ID
	archive, err := zip.NewReader(file, size)
	if err != nil {
		return jobs.ErrInvalid
	}
	rels, err := archive.Open("xl/_rels/workbook.xml.rels")
	if err != nil {
		return jobs.ErrInvalid
	}
	defer rels.Close()
	var links struct {
		Entries []struct {
			ID     string `xml:"Id,attr"`
			Target string `xml:"Target,attr"`
		} `xml:"Relationship"`
	}
	if xml.NewDecoder(io.LimitReader(rels, MaxBytes)).Decode(&links) != nil {
		return jobs.ErrInvalid
	}
	var target string
	for _, entry := range links.Entries {
		if entry.ID != id {
			continue
		}
		if target != "" || entry.Target == "" {
			return jobs.ErrInvalid
		}
		if path.IsAbs(entry.Target) {
			target = strings.TrimPrefix(path.Clean(entry.Target), "/")
		} else {
			target = path.Join("xl", entry.Target)
		}
	}
	sheet, err := archive.Open(target)
	if err != nil {
		return jobs.ErrInvalid
	}
	defer sheet.Close()
	return validateWorksheetXML(ctx, sheet)
}

func validateWorksheetXML(ctx context.Context, r io.Reader) error {
	d := xml.NewDecoder(r)
	var cell, formula, result bool
	for {
		token, err := d.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return jobs.ErrInvalid
		}
		switch tag := token.(type) {
		case xml.StartElement:
			switch tag.Name.Local {
			case "row":
				if err = ctx.Err(); err != nil {
					return err
				}
			case "c":
				for _, a := range tag.Attr {
					if a.Name.Local == "t" && a.Value == "e" {
						return jobs.ErrInvalid
					}
				}
				cell, formula, result = true, false, false
			case "f":
				formula = cell
			case "v":
				result = cell
			}
		case xml.EndElement:
			if tag.Name.Local == "c" {
				if formula && !result {
					return jobs.ErrInvalid
				}
				cell = false
			}
		}
	}
}
