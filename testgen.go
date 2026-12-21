package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

// testgen: one question set per day, published by the daily automation
// through a token-protected endpoint (the same scoped token that guards the
// speaking prompts). The site itself only lists, serves and grades the sets.

var testgenTypes = map[string]bool{
	"choice": true, "fill": true, "translate": true, "writing": true,
}

type testgenQuestion struct {
	Type    string   `json:"type"`
	Prompt  string   `json:"prompt"`
	Options []string `json:"options"`
	Answer  string   `json:"answer"`
	Hint    string   `json:"hint"`
}

func registerTestgenRoutes(mux *http.ServeMux, db *sql.DB) {
	// Daily automation publishes a whole set at once. Re-uploading the same
	// date replaces that day's questions instead of adding duplicates.
	mux.HandleFunc("POST /api/tools/testgen/ingest", func(w http.ResponseWriter, r *http.Request) {
		if !speakingIngestConfigured() {
			writeErr(w, 503, "服务器未配置 SPEAKING_INGEST_TOKEN")
			return
		}
		if !validSpeakingIngestToken(r) {
			writeErr(w, 401, "发布令牌无效")
			return
		}
		var in struct {
			Date      string            `json:"date"`
			Title     string            `json:"title"`
			Questions []testgenQuestion `json:"questions"`
		}
		if err := readJSON(r, &in); err != nil {
			writeErr(w, 400, "请求格式错误")
			return
		}
		date := strings.TrimSpace(in.Date)
		if date == "" {
			date = time.Now().Format("2006-01-02")
		}
		if _, err := time.Parse("2006-01-02", date); err != nil {
			writeErr(w, 400, "date 必须是 YYYY-MM-DD")
			return
		}
		if len(in.Questions) == 0 || len(in.Questions) > 100 {
			writeErr(w, 400, "questions 需要 1 到 100 道题")
			return
		}
		title := strings.TrimSpace(in.Title)
		if title == "" {
			title = date + " 每日练习"
		}
		for _, q := range in.Questions {
			if !testgenTypes[q.Type] || strings.TrimSpace(q.Prompt) == "" {
				writeErr(w, 400, "每题需要 type（choice/fill/translate/writing）和 prompt")
				return
			}
			if q.Type == "choice" {
				if len(q.Options) < 2 {
					writeErr(w, 400, "选择题至少需要两个选项")
					return
				}
				found := false
				for _, o := range q.Options {
					if o == q.Answer {
						found = true
						break
					}
				}
				if !found {
					writeErr(w, 400, "选择题的 answer 必须等于某个 option")
					return
				}
			}
		}

		tx, err := db.Begin()
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer tx.Rollback()
		var setID int64
		err = tx.QueryRow(`SELECT id FROM testgen_set WHERE practice_date=?`, date).Scan(&setID)
		now := time.Now().UTC().Format(time.RFC3339)
		if errors.Is(err, sql.ErrNoRows) {
			res, e := tx.Exec(`INSERT INTO testgen_set(practice_date, title, created_at, updated_at) VALUES(?,?,?,?)`,
				date, title, now, now)
			if e != nil {
				writeErr(w, 500, e.Error())
				return
			}
			setID, _ = res.LastInsertId()
		} else if err != nil {
			writeErr(w, 500, err.Error())
			return
		} else if _, err = tx.Exec(`UPDATE testgen_set SET title=?, updated_at=? WHERE id=?`, title, now, setID); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if _, err = tx.Exec(`DELETE FROM testgen_question WHERE set_id=?`, setID); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		for i, q := range in.Questions {
			options, _ := json.Marshal(q.Options)
			if _, err = tx.Exec(`INSERT INTO testgen_question(set_id, type, prompt, options, answer, hint, sort_order)
				VALUES(?,?,?,?,?,?,?)`, setID, q.Type, strings.TrimSpace(q.Prompt),
				string(options), q.Answer, q.Hint, i); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
		}
		if err = tx.Commit(); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"date": date, "count": len(in.Questions)})
	})

	mux.HandleFunc("GET /api/tools/testgen/list", func(w http.ResponseWriter, r *http.Request) {
		rows, err := db.Query(`SELECT s.practice_date, s.title, COUNT(q.id) FROM testgen_set s
			LEFT JOIN testgen_question q ON q.set_id=s.id
			GROUP BY s.id ORDER BY s.practice_date DESC LIMIT 60`)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer rows.Close()
		sets := []map[string]any{}
		for rows.Next() {
			var date, title string
			var count int
			if err = rows.Scan(&date, &title, &count); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			sets = append(sets, map[string]any{"date": date, "title": title, "count": count})
		}
		writeJSON(w, 200, map[string]any{"sets": sets})
	})

	mux.HandleFunc("GET /api/tools/testgen/{date}", func(w http.ResponseWriter, r *http.Request) {
		date := r.PathValue("date")
		var setID int64
		var title string
		if err := db.QueryRow(`SELECT id, title FROM testgen_set WHERE practice_date=?`, date).
			Scan(&setID, &title); err != nil {
			writeErrHTTP(w, err)
			return
		}
		withKeys := r.URL.Query().Get("with_keys") == "1"
		rows, err := db.Query(`SELECT id, type, prompt, options, answer, hint FROM testgen_question
			WHERE set_id=? ORDER BY sort_order, id`, setID)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer rows.Close()
		questions := []map[string]any{}
		for rows.Next() {
			var id int64
			var typ, prompt, optionsRaw, answer, hint string
			if err = rows.Scan(&id, &typ, &prompt, &optionsRaw, &answer, &hint); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			var options []string
			_ = json.Unmarshal([]byte(optionsRaw), &options)
			if options == nil {
				options = []string{}
			}
			q := map[string]any{
				"id": int(id), "type": typ, "prompt": prompt,
				"options": options, "hint": hint,
			}
			if withKeys {
				q["answer"] = answer
			}
			questions = append(questions, q)
		}
		writeJSON(w, 200, map[string]any{"date": date, "title": title, "questions": questions})
	})

	mux.HandleFunc("DELETE /api/tools/testgen/{date}", func(w http.ResponseWriter, r *http.Request) {
		date := r.PathValue("date")
		var setID int64
		if err := db.QueryRow(`SELECT id FROM testgen_set WHERE practice_date=?`, date).Scan(&setID); err != nil {
			writeErrHTTP(w, err)
			return
		}
		tx, err := db.Begin()
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		defer tx.Rollback()
		if _, err = tx.Exec(`DELETE FROM testgen_question WHERE set_id=?`, setID); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if _, err = tx.Exec(`DELETE FROM testgen_set WHERE id=?`, setID); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if err = tx.Commit(); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	})
}
