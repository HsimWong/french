package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"time"
)

// PDFs are kept in the same SQLite file as notes: a single french.db is still
// a complete backup. 25 MB covers ordinary study material without letting a
// accidental upload fill the VPS disk.
const maxToolPDFBytes = 25 << 20

type pdfOverlay struct {
	ID    string  `json:"id"`
	Page  int     `json:"page"`
	Type  string  `json:"type"`
	X     float64 `json:"x"`
	Y     float64 `json:"y"`
	W     float64 `json:"w"`
	H     float64 `json:"h"`
	Color string  `json:"color"`
	Text  string  `json:"text"`
}

func registerToolRoutes(mux *http.ServeMux, db *sql.DB) {
	mux.HandleFunc("POST /api/tools/pdf", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxToolPDFBytes+(2<<20))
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
			writeErr(w, 400, "PDF 不能超过 25 MB")
			return
		}
		raw, err := io.ReadAll(io.LimitReader(file, maxToolPDFBytes+1))
		if err != nil || len(raw) == 0 {
			writeErr(w, 400, "读取 PDF 失败")
			return
		}
		if len(raw) > maxToolPDFBytes || !bytes.HasPrefix(raw, []byte("%PDF-")) {
			writeErr(w, 400, "只接受真正的 PDF 文件（最大 25 MB）")
			return
		}
		name := filepath.Base(filepath.ToSlash(head.Filename))
		if name == "" || name == "." || name == "/" {
			name = "document.pdf"
		}
		now := time.Now().UTC().Format(time.RFC3339)
		res, err := db.Exec(`INSERT INTO tool_pdf(name, size, data, overlays_json, created_at, updated_at)
			VALUES(?,?,?,'[]',?,?)`, name, len(raw), raw, now, now)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		id, _ := res.LastInsertId()
		writeJSON(w, 201, map[string]any{
			"id": id, "name": name, "size": len(raw), "url": toolPDFURL(id),
		})
	})

	mux.HandleFunc("GET /api/tools/pdf/list", func(w http.ResponseWriter, r *http.Request) {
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
		if _, err = db.Exec(`DELETE FROM tool_pdf WHERE id=?`, id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	mux.HandleFunc("GET /api/tools/pdf/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var raw []byte
		var name string
		if err = db.QueryRow(`SELECT data, name FROM tool_pdf WHERE id=?`, id).Scan(&raw, &name); err != nil {
			writeErrHTTP(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/pdf")
		w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
		w.Header().Set("Content-Disposition", "inline; filename=\"pdf-"+strconv.FormatInt(id, 10)+".pdf\"")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write(raw)
	})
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
