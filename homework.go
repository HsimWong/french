package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Markdown homework: the .md text is small and stays in SQLite, but images,
// audio and video are written to disk so a long recording never bloats the
// main database. HOMEWORK_MEDIA_DIR is configurable for the VPS; default is
// relative to the working directory, matching TOOL_PDF_DIR / speaking videos.
const maxHomeworkMediaBytes = 200 << 20 // 200 MB is plenty for a lesson clip

func homeworkMediaDir() string {
	dir := strings.TrimSpace(os.Getenv("HOMEWORK_MEDIA_DIR"))
	if dir == "" {
		dir = filepath.Join("data", "homework-media")
	}
	return dir
}

func homeworkMediaURL(id int64) string {
	return "api/homework/media/" + strconv.FormatInt(id, 10)
}

// homeworkMediaKind maps sniffed bytes (never the declared Content-Type or
// the file extension) to one of the three renderer kinds. MP4/M4A often sniff
// as application/octet-stream, so those get a narrow extension-based fallback.
func homeworkMediaKind(head []byte, ext string) (string, string, error) {
	mime := http.DetectContentType(head)
	switch {
	case strings.HasPrefix(mime, "image/"):
		switch mime {
		case "image/jpeg", "image/png", "image/gif", "image/webp":
			return mime, "image", nil
		}
	case strings.HasPrefix(mime, "audio/"), strings.HasPrefix(mime, "video/"):
		return mime, strings.SplitN(mime, "/", 2)[0], nil
	}
	// Browsers and the Go sniffer disagree on ISO-BMFF (m4a/mp4) and WebM.
	if mime == "application/octet-stream" {
		switch strings.ToLower(ext) {
		case ".mp3":
			return "audio/mpeg", "audio", nil
		case ".m4a":
			return "audio/mp4", "audio", nil
		case ".ogg":
			return "audio/ogg", "audio", nil
		case ".wav":
			return "audio/wav", "audio", nil
		case ".mp4":
			return "video/mp4", "video", nil
		case ".webm":
			return "video/webm", "video", nil
		}
	}
	return "", "", errors.New("只支持 JPG / PNG / GIF / WebP 图片，MP3 / M4A / OGG / WAV 音频或 MP4 / WebM 视频")
}

// homeworkKind keeps the two document collections (作业 / 课文笔记) in one
// table. Anything other than "lesson" falls back to "homework" so old clients
// and existing rows keep behaving exactly as before.
func homeworkKind(kind string) string {
	if strings.TrimSpace(kind) == "lesson" {
		return "lesson"
	}
	return "homework"
}

// homeworkDocType keeps old rows (and clients that omit the field) in the
// original writing mode; only an explicit "dictation" switches on the answer
// checker.
func homeworkDocType(t string) string {
	if strings.TrimSpace(t) == "dictation" {
		return "dictation"
	}
	return "writing"
}

func randomHomeworkName(ext string) (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b) + ext, nil
}

func registerHomeworkRoutes(mux *http.ServeMux, db *sql.DB) {
	dir := homeworkMediaDir()
	_ = os.MkdirAll(dir, 0o755)

	// ---- documents -------------------------------------------------------
	mux.HandleFunc("POST /api/homework", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Name     string `json:"name"`
			Markdown string `json:"markdown"`
			Kind     string `json:"kind"`
			DocType  string `json:"doc_type"`
			Answer   string `json:"answer"`
		}
		if err := readJSON(r, &in); err != nil {
			writeErr(w, 400, "请求格式错误")
			return
		}
		name := strings.TrimSpace(in.Name)
		if name == "" {
			if homeworkKind(in.Kind) == "lesson" {
				name = "未命名笔记"
			} else {
				name = "未命名作业"
			}
		}
		if len([]rune(name)) > 120 {
			name = string([]rune(name)[:120])
		}
		kind := homeworkKind(in.Kind)
		docType := homeworkDocType(in.DocType)
		if len(in.Answer) > 4<<20 {
			writeErr(w, 400, "正确答案不能超过 4 MB")
			return
		}
		now := time.Now().UTC().Format(time.RFC3339)
		res, err := db.Exec(`INSERT INTO homework_doc(name, markdown, kind, doc_type, answer, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`,
			name, in.Markdown, kind, docType, in.Answer, now, now)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		id, _ := res.LastInsertId()
		writeJSON(w, 201, map[string]any{"id": id, "name": name, "kind": kind, "doc_type": docType})
	})

	mux.HandleFunc("GET /api/homework/list", func(w http.ResponseWriter, r *http.Request) {
		kind := homeworkKind(r.URL.Query().Get("kind"))
		rows, err := db.Query(`SELECT id, name, length(markdown), doc_type, created_at, updated_at FROM homework_doc WHERE kind=? ORDER BY updated_at DESC, id DESC LIMIT 100`, kind)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer rows.Close()
		list := []map[string]any{}
		for rows.Next() {
			var id int64
			var name, docType, created, updated string
			var size int
			if err = rows.Scan(&id, &name, &size, &docType, &created, &updated); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			list = append(list, map[string]any{
				"id": id, "name": name, "size": size, "doc_type": docType,
				"created_at": created, "updated_at": updated,
			})
		}
		writeJSON(w, 200, map[string]any{"documents": list})
	})

	mux.HandleFunc("GET /api/homework/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var name, markdown, docType, answer, created, updated string
		if err = db.QueryRow(`SELECT name, markdown, doc_type, answer, created_at, updated_at FROM homework_doc WHERE id=?`, id).
			Scan(&name, &markdown, &docType, &answer, &created, &updated); err != nil {
			writeErrHTTP(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{
			"id": id, "name": name, "markdown": markdown,
			"doc_type": docType, "answer": answer,
			"created_at": created, "updated_at": updated,
		})
	})

	mux.HandleFunc("PUT /api/homework/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var in struct {
			Name     *string `json:"name"`
			Markdown *string `json:"markdown"`
			DocType  *string `json:"doc_type"`
			Answer   *string `json:"answer"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
		if err = dec.Decode(&in); err != nil {
			writeErr(w, 400, "文档内容过大或格式错误")
			return
		}
		if in.Name == nil && in.Markdown == nil && in.DocType == nil && in.Answer == nil {
			writeErr(w, 400, "没有要保存的内容")
			return
		}
		if in.Markdown != nil && len(*in.Markdown) > 4<<20 {
			writeErr(w, 400, "单个文档不能超过 4 MB")
			return
		}
		if in.Answer != nil && len(*in.Answer) > 4<<20 {
			writeErr(w, 400, "正确答案不能超过 4 MB")
			return
		}
		now := time.Now().UTC().Format(time.RFC3339)
		sets := []string{"updated_at=?"}
		args := []any{now}
		if in.Name != nil {
			sets = append(sets, "name=?")
			args = append(args, *in.Name)
		}
		if in.Markdown != nil {
			sets = append(sets, "markdown=?")
			args = append(args, *in.Markdown)
		}
		if in.DocType != nil {
			sets = append(sets, "doc_type=?")
			args = append(args, homeworkDocType(*in.DocType))
		}
		if in.Answer != nil {
			sets = append(sets, "answer=?")
			args = append(args, *in.Answer)
		}
		args = append(args, id)
		res, err := db.Exec(`UPDATE homework_doc SET `+strings.Join(sets, ", ")+` WHERE id=?`, args...)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			writeErr(w, 404, "文档不存在")
			return
		}
		writeJSON(w, 200, map[string]any{"saved_at": now})
	})

	mux.HandleFunc("DELETE /api/homework/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if _, err = db.Exec(`DELETE FROM homework_doc WHERE id=?`, id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})

	// ---- media -----------------------------------------------------------
	mux.HandleFunc("POST /api/homework/media", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxHomeworkMediaBytes+(4<<20))
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			writeErr(w, 400, "文件过大或上传格式有误")
			return
		}
		file, head, err := r.FormFile("file")
		if err != nil {
			writeErr(w, 400, "请选择要上传的文件")
			return
		}
		defer file.Close()
		if head.Size > maxHomeworkMediaBytes {
			writeErr(w, 400, "文件不能超过 200 MB")
			return
		}
		buf := make([]byte, 512)
		n, err := io.ReadFull(file, buf)
		if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
			writeErr(w, 400, "读取文件失败")
			return
		}
		buf = buf[:n]
		ext := strings.ToLower(filepath.Ext(head.Filename))
		mime, kind, err := homeworkMediaKind(buf, ext)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if err = os.MkdirAll(dir, 0o755); err != nil {
			writeErr(w, 500, "无法创建媒体目录: "+err.Error())
			return
		}
		stored, err := randomHomeworkName(ext)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		tmp, err := os.CreateTemp(dir, ".upload-*")
		if err != nil {
			writeErr(w, 500, "无法写入文件: "+err.Error())
			return
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName)
		if _, err = tmp.Write(buf); err != nil {
			tmp.Close()
			writeErr(w, 500, err.Error())
			return
		}
		written, err := io.Copy(tmp, io.LimitReader(file, maxHomeworkMediaBytes+1))
		if err != nil || n+int(written) > maxHomeworkMediaBytes || n+int(written) == 0 {
			tmp.Close()
			writeErr(w, 400, "文件读取失败或超过 200 MB")
			return
		}
		if err = tmp.Close(); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if err = os.Rename(tmpName, filepath.Join(dir, stored)); err != nil {
			writeErr(w, 500, "无法保存文件: "+err.Error())
			return
		}
		name := filepath.Base(filepath.ToSlash(head.Filename))
		now := time.Now().UTC().Format(time.RFC3339)
		size := n + int(written)
		res, err := db.Exec(`INSERT INTO homework_media(original_name, stored_name, mime, kind, size, created_at) VALUES(?,?,?,?,?,?)`,
			name, stored, mime, kind, size, now)
		if err != nil {
			_ = os.Remove(filepath.Join(dir, stored))
			writeErr(w, 500, err.Error())
			return
		}
		id, _ := res.LastInsertId()
		// The markdown snippet is built server-side so the browser never has
		// to guess which of the three syntax forms to insert. Use a fixed
		// label: a raw filename may contain ] or * and break the md syntax.
		url := homeworkMediaURL(id)
		var markdown string
		switch kind {
		case "image":
			markdown = "![图片](" + url + ")"
		case "audio":
			markdown = "!audio[音频](" + url + ")"
		case "video":
			markdown = "!video[视频](" + url + ")"
		}
		writeJSON(w, 201, map[string]any{
			"id": id, "url": homeworkMediaURL(id), "name": name,
			"mime": mime, "kind": kind, "size": size, "markdown": markdown,
		})
	})

	mux.HandleFunc("GET /api/homework/media/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var stored, original, mime string
		if err = db.QueryRow(`SELECT stored_name, original_name, mime FROM homework_media WHERE id=?`, id).
			Scan(&stored, &original, &mime); err != nil {
			writeErrHTTP(w, err)
			return
		}
		if filepath.Base(stored) != stored {
			writeErr(w, 500, "媒体文件名非法")
			return
		}
		f, err := os.Open(filepath.Join(dir, stored))
		if err != nil {
			writeErr(w, 404, "媒体文件不存在")
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", mime)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "private, max-age=86400")
		// ServeContent supports Range, so audio/video can be seeked in-browser.
		http.ServeContent(w, r, original, time.Time{}, f)
	})

	mux.HandleFunc("DELETE /api/homework/media/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := pathID(r, "id")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		var stored string
		if err = db.QueryRow(`SELECT stored_name FROM homework_media WHERE id=?`, id).Scan(&stored); err != nil {
			writeErrHTTP(w, err)
			return
		}
		if _, err = db.Exec(`DELETE FROM homework_media WHERE id=?`, id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if filepath.Base(stored) == stored {
			_ = os.Remove(filepath.Join(dir, stored))
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})
}
