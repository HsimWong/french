package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// PDF bytes live on disk, not in french.db: a 500 MB upload would otherwise
// balloon the database and every backup. Only metadata and overlays stay in
// SQLite. Old rows still carry their bytes in data and keep working.
const maxToolPDFBytes = 500 << 20

func toolPDFDir() string {
	dir := strings.TrimSpace(os.Getenv("TOOL_PDF_DIR"))
	if dir == "" {
		dir = filepath.Join("data", "tool-pdfs")
	}
	return dir
}

// file_name is empty for browser uploads (id.pdf) and set for PDFs dropped
// into the directory by hand.
func toolPDFPath(id int64, stored string) string {
	if stored == "" {
		stored = strconv.FormatInt(id, 10) + ".pdf"
	}
	return filepath.Join(toolPDFDir(), stored)
}

// importDroppedPDFs registers PDFs copied straight into TOOL_PDF_DIR, so a
// large file never has to travel through the browser. Called on startup and
// whenever the document list is opened.
func importDroppedPDFs(db *sql.DB) {
	dir := toolPDFDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || strings.HasPrefix(name, ".") || !strings.EqualFold(filepath.Ext(name), ".pdf") {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.Size() == 0 || info.Size() > maxToolPDFBytes {
			continue
		}
		var exists int
		if err = db.QueryRow(`SELECT 1 FROM tool_pdf WHERE name=? AND size=? LIMIT 1`, name, info.Size()).Scan(&exists); err == nil {
			continue
		}
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		magic := make([]byte, 5)
		_, err = io.ReadFull(f, magic)
		f.Close()
		if err != nil || !bytes.Equal(magic, []byte("%PDF-")) {
			continue
		}
		now := time.Now().UTC().Format(time.RFC3339)
		_, _ = db.Exec(`INSERT INTO tool_pdf(name, size, data, file_name, overlays_json, created_at, updated_at)
			VALUES(?,?,?,?,'[]',?,?)`, name, info.Size(), []byte{}, name, now, now)
	}
}

type pdfOverlay struct {
	ID     string  `json:"id"`
	Page   int     `json:"page"`
	Type   string  `json:"type"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	W      float64 `json:"w"`
	H      float64 `json:"h"`
	Color  string  `json:"color"`
	Text   string  `json:"text"`
	NoteID int     `json:"note_id,omitempty"`
}

func registerToolRoutes(mux *http.ServeMux, db *sql.DB) {
	_ = os.MkdirAll(toolPDFDir(), 0o755)
	importDroppedPDFs(db)

	mux.HandleFunc("POST /api/tools/pdf", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxToolPDFBytes+(4<<20))
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			writeErr(w, 400, "PDF 文件过大或上传格式有误")
			return
		}
		file, head, err := r.FormFile("file")
		if err != nil {
			writeErr(w, 400, "请选择要上传的 PDF 文件")
			return
		}
		defer file.Close()
		if head.Size > maxToolPDFBytes {
			writeErr(w, 400, "PDF 不能超过 500 MB")
			return
		}
		dir := toolPDFDir()
		if err = os.MkdirAll(dir, 0o755); err != nil {
			writeErr(w, 500, "无法创建 PDF 存储目录: "+err.Error())
			return
		}
		tmp, err := os.CreateTemp(dir, ".upload-*.pdf")
		if err != nil {
			writeErr(w, 500, "无法写入 PDF: "+err.Error())
			return
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName)
		n, err := io.Copy(tmp, io.LimitReader(file, maxToolPDFBytes+1))
		if err != nil || n > maxToolPDFBytes || n == 0 {
			tmp.Close()
			writeErr(w, 400, "PDF 读取失败或超过 500 MB")
			return
		}
		if _, err = tmp.Seek(0, io.SeekStart); err != nil {
			tmp.Close()
			writeErr(w, 500, err.Error())
			return
		}
		magic := make([]byte, 5)
		if _, err = io.ReadFull(tmp, magic); err != nil || !bytes.Equal(magic, []byte("%PDF-")) {
			tmp.Close()
			writeErr(w, 400, "只接受真正的 PDF 文件（最大 500 MB）")
			return
		}
		if err = tmp.Close(); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		name := filepath.Base(filepath.ToSlash(head.Filename))
		if name == "" || name == "." || name == "/" {
			name = "document.pdf"
		}
		now := time.Now().UTC().Format(time.RFC3339)
		res, err := db.Exec(`INSERT INTO tool_pdf(name, size, data, file_name, overlays_json, created_at, updated_at)
			VALUES(?,?,?,'','[]',?,?)`, name, n, []byte{}, now, now)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		id, _ := res.LastInsertId()
		if err = os.Rename(tmpName, toolPDFPath(id, "")); err != nil {
			_, _ = db.Exec(`DELETE FROM tool_pdf WHERE id=?`, id)
			writeErr(w, 500, "无法保存 PDF 文件: "+err.Error())
			return
		}
		writeJSON(w, 201, map[string]any{
			"id": id, "name": name, "size": n, "url": toolPDFURL(id),
		})
	})

	mux.HandleFunc("GET /api/tools/pdf/list", func(w http.ResponseWriter, r *http.Request) {
		importDroppedPDFs(db)
		rows, err := db.Query(`SELECT id, name, size, created_at, updated_at FROM tool_pdf ORDER BY id DESC LIMIT 50`)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer rows.Close()
		list := []map[string]any{}
		for rows.Next() {
			var id, size int64
			var name, created, updated string
			if err = rows.Scan(&id, &name, &size, &created, &updated); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			list = append(list, map[string]any{
				"id": id, "name": name, "size": size,
				"created_at": created, "updated_at": updated, "url": toolPDFURL(id),
			})
		}
		writeJSON(w, 200, map[string]any{"documents": list})
	})

	mux.HandleFunc("GET /api/tools/pdf/{id}/overlays", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var raw string
		if err = db.QueryRow(`SELECT overlays_json FROM tool_pdf WHERE id=?`, id).Scan(&raw); err != nil {
			writeErrHTTP(w, err)
			return
		}
		overlays := []pdfOverlay{}
		if err = json.Unmarshal([]byte(raw), &overlays); err != nil {
			overlays = []pdfOverlay{}
		}
		writeJSON(w, 200, map[string]any{"overlays": overlays})
	})

	mux.HandleFunc("PUT /api/tools/pdf/{id}/overlays", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var body struct {
			Overlays []pdfOverlay `json:"overlays"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
		if err = dec.Decode(&body); err != nil {
			writeErr(w, 400, "标注数据格式错误或过大")
			return
		}
		for _, o := range body.Overlays {
			if o.Page < 1 || o.Page > 10000 || (o.Type != "highlight" && o.Type != "note" && o.Type != "cover") {
				writeErr(w, 400, "标注数据不合法")
				return
			}
			if len(o.Text) > 4000 {
				writeErr(w, 400, "单条批注不能超过 4000 字")
				return
			}
		}
		payload, _ := json.Marshal(body.Overlays)
		res, err := db.Exec(`UPDATE tool_pdf SET overlays_json=?, updated_at=? WHERE id=?`,
			string(payload), time.Now().UTC().Format(time.RFC3339), id)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			writeErr(w, 404, "文档不存在")
			return
		}
		writeJSON(w, 200, map[string]any{"saved": len(body.Overlays)})
	})

	mux.HandleFunc("DELETE /api/tools/pdf/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var stored string
		_ = db.QueryRow(`SELECT file_name FROM tool_pdf WHERE id=?`, id).Scan(&stored)
		if _, err = db.Exec(`DELETE FROM note WHERE pdf_id=?`, id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if _, err = db.Exec(`DELETE FROM tool_pdf WHERE id=?`, id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		_ = os.Remove(toolPDFPath(id, stored))
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("GET /api/tools/pdf/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var name, stored string
		if err = db.QueryRow(`SELECT name, file_name FROM tool_pdf WHERE id=?`, id).Scan(&name, &stored); err != nil {
			writeErrHTTP(w, err)
			return
		}
		// ServeContent supports Range, so pdf.js can seek in very large files.
		if f, ferr := os.Open(toolPDFPath(id, stored)); ferr == nil {
			defer f.Close()
			w.Header().Set("Content-Type", "application/pdf")
			w.Header().Set("Content-Disposition", "inline; filename=\"pdf-"+strconv.FormatInt(id, 10)+".pdf\"")
			w.Header().Set("Cache-Control", "private, max-age=3600")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			http.ServeContent(w, r, name, time.Time{}, f)
			return
		}
		// Rows uploaded before disk storage still hold their bytes here.
		var raw []byte
		if err = db.QueryRow(`SELECT data FROM tool_pdf WHERE id=?`, id).Scan(&raw); err != nil {
			writeErrHTTP(w, err)
			return
		}
		if len(raw) == 0 {
			writeErr(w, 404, "PDF 文件不存在")
			return
		}
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Disposition", "inline; filename=\"pdf-"+strconv.FormatInt(id, 10)+".pdf\"")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// Legacy blob rows use ServeContent too, so pdf.js can Range-seek them.
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(raw))
	})
}

// syncNoteOverlay keeps overlays_json in step with note edits made in
// 笔记汇总, so an exported PDF always carries the latest annotation text.
func syncNoteOverlay(db *sql.DB, noteID int64, text string, remove bool) error {
	var pdfID sql.NullInt64
	var overlayID string
	if err := db.QueryRow(`SELECT pdf_id, pdf_overlay_id FROM note WHERE id=?`, noteID).Scan(&pdfID, &overlayID); err != nil {
		return err
	}
	if !pdfID.Valid || overlayID == "" {
		return nil
	}
	var raw string
	if err := db.QueryRow(`SELECT overlays_json FROM tool_pdf WHERE id=?`, pdfID.Int64).Scan(&raw); err != nil {
		return err
	}
	overlays := []pdfOverlay{}
	_ = json.Unmarshal([]byte(raw), &overlays)
	changed := false
	kept := make([]pdfOverlay, 0, len(overlays))
	for _, o := range overlays {
		if o.ID != overlayID {
			kept = append(kept, o)
			continue
		}
		changed = true
		if remove {
			continue
		}
		o.Text = text
		o.NoteID = int(noteID)
		kept = append(kept, o)
	}
	if !changed {
		return nil
	}
	payload, _ := json.Marshal(kept)
	_, err := db.Exec(`UPDATE tool_pdf SET overlays_json=?, updated_at=? WHERE id=?`,
		string(payload), time.Now().UTC().Format(time.RFC3339), pdfID.Int64)
	return err
}

func writeErrHTTP(w http.ResponseWriter, err error) {
	if err == sql.ErrNoRows {
		writeErr(w, 404, "文档不存在")
		return
	}
	writeErr(w, 500, err.Error())
}

func toolPDFURL(id int64) string {
	return "api/tools/pdf/" + strconv.FormatInt(id, 10)
}
