// A small HTTP server that follows the container requirements in the README of this repository.
package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	version := os.Getenv("APP_VERSION")
	mux := http.NewServeMux()

	// The readiness path. It does not check external services, and it returns the version so that a deployment can
	// wait for the new one.
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]string{"version": version})
	})

	// Shows what reached the container.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]string{
			"method":            r.Method,
			"host":              r.Host,
			"uri":               r.RequestURI,
			"x-forwarded-proto": r.Header.Get("X-Forwarded-Proto"),
			"x-forwarded-host":  r.Header.Get("X-Forwarded-Host"),
		})
	})

	// Takes 3 seconds, to see that a request in progress finishes after SIGTERM.
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(3 * time.Second):
			writeJSON(w, map[string]string{"version": version})
		case <-r.Context().Done():
		}
	})

	server := &http.Server{
		Addr:              "0.0.0.0:8080",
		Handler:           http.TimeoutHandler(mux, 30*time.Second, "timeout"),
		ReadHeaderTimeout: 5 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	failed := make(chan error, 1)
	go func() { failed <- server.ListenAndServe() }()
	select {
	case err := <-failed:
		log.Fatal(err)
	case <-ctx.Done():
		log.Print("shutting down")
	}

	// Shorter than drainTimeoutMs (10 seconds by default), after which the container is destroyed.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		log.Fatal(err)
	}
	log.Print("stopped")
}

func writeJSON(w http.ResponseWriter, v map[string]string) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Print(err)
	}
}
