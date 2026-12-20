package main

import (
	"encoding/json"
	"github.com/pelletier/go-toml/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func put(t *testing.T, root, name, content string) {
	t.Helper()
	file := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

// Simulate two desktop builds and a changing connection. All files are synthetic.
func TestUpgradeAndIsolation(t *testing.T) {
	root := t.TempDir()
	t.Setenv("ProgramFiles", root)
	home, local := filepath.Join(root, "config"), filepath.Join(root, "local")
	var previous string
	for _, version := range []string{"1.1", "1.2"} {
		pkg := filepath.Join(root, "WindowsApps", "OpenAI.Codex_"+version+"_x64__2p2nqsd0c76g0", "app", "resources")
		for _, name := range cliFiles {
			put(t, pkg, name, "cli"+version)
		}
		for _, name := range nodeFiles {
			put(t, pkg, "cua_node/"+name, "node"+version)
		}
		for _, name := range []string{"cua", "sky", "cua-repl", "browser-desktop"} {
			put(t, pkg, "cua_node/bin/node_modules/@oai/"+name+"/package.json", "{}")
		}
		bin := filepath.Join(pkg, "cua_node", "bin")
		app := filepath.Join(bin, "node_repl.exe")
		text := "[mcp_servers.node_repl]\ncommand='" + app + "'\n[mcp_servers.node_repl.env]\nBROWSER_USE_CODEX_APP_VERSION='" + version + "'\nNODE_REPL_NODE_PATH='" + filepath.Join(bin, "node.exe") + "'\n[plugins.'" + plugin + "']\nenabled=true\n"
		put(t, home, "config.toml", text)
		for _, pipe := range []string{"pipe-A", "pipe-B"} {
			meta := map[string]any{"command": app, "args": []string{"--require-browser-access"}, "env": map[string]string{"SKY_CUA_NATIVE_PIPE_DIRECTORY": pipe, "CODEX_CLI_PATH": filepath.Join(pkg, "codex.exe")}, "enabled_tools": []string{"js"}}
			raw, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{"cua_repl": meta}})
			put(t, home, "plugins/cache/openai-bundled/unified-computer-use/"+version+"/.mcp.json", string(raw))
			args, err := overrides(home, local)
			if err != nil {
				t.Fatal(err)
			}
			if len(args) != 6 {
				t.Fatalf("unexpected overrides: %d", len(args))
			}
			var check struct {
				Servers map[string]struct {
					Command string
					Args    []string
					Env     map[string]string
				} `toml:"mcp_servers"`
			}
			if err = toml.Unmarshal([]byte(args[5]), &check); err != nil {
				t.Fatal(err)
			}
			s := check.Servers["cua_repl"]
			if !regular(s.Command) || !regular(s.Env["CODEX_CLI_PATH"]) || s.Env["SKY_CUA_NATIVE_PIPE_DIRECTORY"] != pipe || len(s.Args) != 1 || s.Args[0] != "--require-browser-access" {
				t.Fatal("definition not preserved")
			}
			if version == "1.2" && s.Command == previous {
				t.Fatal("stale runtime selected")
			}
			if version == "1.1" {
				previous = s.Command
			}
			if !strings.HasPrefix(s.Command, local+string(os.PathSeparator)) {
				t.Fatal("not private")
			}
			if cfg, _ := os.ReadFile(filepath.Join(home, "config.toml")); string(cfg) != text {
				t.Fatal("modified user config")
			}
		}
	}
	if !regular(previous) {
		t.Fatal("old version removed")
	}
}

func TestLeaveCustomPath(t *testing.T) {
	root := t.TempDir()
	put(t, root, "config.toml", "[mcp_servers.node_repl]\ncommand='my-repl.exe'\n")
	args, err := overrides(root, root)
	if err != nil || len(args) != 0 {
		t.Fatal("custom command changed")
	}
}

func TestSourceValidation(t *testing.T) {
	t.Setenv("ProgramFiles", t.TempDir())
	if _, ok := packageRoot(filepath.Join(os.Getenv("ProgramFiles"), "WindowsApps", "OpenAI.Codex_1.1_x64__other", "app", "resources", "cua_node", "bin", "node_repl.exe")); ok {
		t.Fatal("unexpected package accepted")
	}
}

func TestCLIEntryPoints(t *testing.T) {
	for _, args := range [][]string{nil, {"app-server", "-c", "thread_unload_delay_secs=0"}, {"--resume"}, {"exec", "prompt"}, {"-c", "model=\"abc\"", "resume"}, {"prompt with spaces"}} {
		if !needsRuntime(args) {
			t.Fatalf("missed CLI mode %v", args)
		}
		got := isolate(args, []string{"-c", "mcp_servers.cua_repl={}"})
		if len(got) != 2+len(args) || strings.Join(got[2:], "|") != strings.Join(args, "|") {
			t.Fatal("args changed")
		}
	}
	for _, args := range [][]string{{"--version"}, {"login"}, {"update"}, {"mcp", "add"}} {
		if needsRuntime(args) {
			t.Fatalf("unexpected override %v", args)
		}
	}
	explicit := []string{"-c", "plugins." + plugin + ".enabled=false"}
	got := isolate(explicit, []string{"-c", "mcp_servers.cua_repl={}"})
	if len(got) != 2 || got[1] != explicit[1] {
		t.Fatal("plugin override ignored")
	}
}
