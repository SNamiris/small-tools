package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Same content keys as the Windows desktop application's copied runtimes.
var nodeFiles = []string{"manifest.json", "bin/node.exe", "bin/node_repl.exe"}
var cliFiles = []string{"codex.exe", "codex-code-mode-host.exe", "codex-windows-sandbox-setup.exe", "codex-command-runner.exe"}
var storePackage = regexp.MustCompile("(?i)^OpenAI[.]Codex_[0-9.]+_(x64|arm64)__2p2nqsd0c76g0$")

type paths struct{ source, bin, cli string }

func packageRoot(command string) (string, bool) {
	if !filepath.IsAbs(command) {
		return "", false
	}
	root := filepath.Clean(command)
	for range 5 {
		root = filepath.Dir(root)
	}
	if !storePackage.MatchString(filepath.Base(root)) || !strings.EqualFold(filepath.Dir(root), filepath.Join(os.Getenv("ProgramFiles"), "WindowsApps")) {
		return "", false
	}
	resources := filepath.Join(root, "app", "resources")
	return resources, strings.EqualFold(filepath.Clean(command), filepath.Join(resources, "cua_node", "bin", "node_repl.exe"))
}

func regular(name string) bool {
	info, err := os.Lstat(name)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func digest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func contentKey(dir string, files []string) (string, error) {
	h := sha256.New()
	for _, name := range files {
		p := filepath.Join(dir, name)
		if !regular(p) {
			return "", fmt.Errorf("missing component %s", name)
		}
		sum, err := digest(p)
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "%s\x00%s\x00", name, sum)
	}
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func verify(dir string, files []string, key string, tree bool) bool {
	if tree {
		for _, pkg := range []string{"sky", "cua", "cua-repl", "browser-desktop"} {
			if !regular(filepath.Join(dir, "bin", "node_modules", "@oai", pkg, "package.json")) {
				return false
			}
		}
	}
	id, err := contentKey(dir, files)
	return err == nil && id == key
}

func copyOne(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	closeErr := out.Close()
	if err != nil {
		return err
	}
	return closeErr
}

// Prefer the app-managed copy. A new Store build may ship without a local copy.
// Only publish an exact, verified set in our own cache. Never modify the Store
// installation, the app's cache, or a previously published runtime.
func resolveCopy(src, official, cache string, files []string, tree bool) (string, error) {
	id, err := contentKey(src, files)
	if err != nil {
		return "", err
	}
	for _, root := range []string{official, cache} {
		dir := filepath.Join(root, id)
		if verify(dir, files, id, tree) {
			return dir, nil
		}
	}
	dst := filepath.Join(cache, id)
	if _, err := os.Lstat(dst); !os.IsNotExist(err) {
		return "", fmt.Errorf("invalid existing runtime %s", dst)
	}
	if err = os.MkdirAll(cache, 0700); err != nil {
		return "", err
	}
	tmp, err := os.MkdirTemp(cache, ".preparing-")
	if err != nil {
		return "", err
	}
	defer func() {
		if filepath.Dir(tmp) == filepath.Clean(cache) && strings.HasPrefix(filepath.Base(tmp), ".preparing-") {
			_ = os.RemoveAll(tmp)
		}
	}()
	if tree {
		err = filepath.WalkDir(src, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(src, path)
			if err != nil || !filepath.IsLocal(rel) {
				return fmt.Errorf("unexpected component path")
			}
			target := filepath.Join(tmp, rel)
			if entry.IsDir() {
				return os.MkdirAll(target, 0700)
			}
			if !entry.Type().IsRegular() {
				return fmt.Errorf("unexpected link: %s", rel)
			}
			if err = copyOne(path, target); err != nil {
				return err
			}
			a, err := digest(path)
			if err != nil {
				return err
			}
			b, err := digest(target)
			if err != nil || a != b {
				return fmt.Errorf("copy verification failed for %s", rel)
			}
			return nil
		})
		if err != nil {
			return "", err
		}
	} else {
		for _, name := range files {
			if err = copyOne(filepath.Join(src, name), filepath.Join(tmp, name)); err != nil {
				return "", err
			}
		}
	}
	if !verify(tmp, files, id, tree) {
		return "", fmt.Errorf("runtime verification failed")
	}
	if err = os.Rename(tmp, dst); err != nil && !verify(dst, files, id, tree) {
		return "", err
	}
	return dst, nil
}

func resolve(root, local string) (paths, error) {
	base := filepath.Join(local, "OpenAI", "Codex")
	private := filepath.Join(local, "Codex-CLI-Runtime", "cache")
	node, err := resolveCopy(filepath.Join(root, "cua_node"), filepath.Join(base, "runtimes", "cua_node"), filepath.Join(private, "node"), nodeFiles, true)
	if err != nil {
		return paths{}, err
	}
	cli, err := resolveCopy(root, filepath.Join(base, "bin"), filepath.Join(private, "cli"), cliFiles, false)
	if err != nil {
		return paths{}, err
	}
	return paths{root, filepath.Join(node, "bin"), filepath.Join(cli, "codex.exe")}, nil
}
