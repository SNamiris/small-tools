// Per-user Codex CLI entry point. Start the original npm package by absolute
// path, so the shell, T3 and other CLI callers can use the same runtime.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/pelletier/go-toml/v2"
)

const plugin = "unified-computer-use@openai-bundled"

type settings struct {
	Servers map[string]struct {
		Command string
		Enabled *bool
		Env     map[string]string
	} `toml:"mcp_servers"`
	Plugins map[string]struct {
		Enabled *bool
		Servers map[string]struct{ Enabled *bool } `toml:"mcp_servers"`
	} `toml:"plugins"`
}

// Encode the plugin's JSON values as one TOML inline table for Codex -c.
// JSON string escapes are TOML-compatible for the plugin's strings.
func literal(v any) (string, error) {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for key := range x {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			key, _ := json.Marshal(k)
			val, err := literal(x[k])
			if err != nil {
				return "", err
			}
			parts = append(parts, string(key)+"="+val)
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	case []any:
		a := make([]string, len(x))
		for i, val := range x {
			s, err := literal(val)
			if err != nil {
				return "", err
			}
			a[i] = s
		}
		return "[" + strings.Join(a, ",") + "]", nil
	case string, bool, json.Number:
		b, err := json.Marshal(x)
		return string(b), err
	default:
		return "", fmt.Errorf("unexpected plugin value %T", v)
	}
}

func (p paths) mapped(key, value string) string {
	old := filepath.Join(p.source, "cua_node", "bin")
	switch key {
	case "NODE_REPL_NODE_PATH":
		if strings.EqualFold(value, filepath.Join(old, "node.exe")) {
			return filepath.Join(p.bin, "node.exe")
		}
	case "NODE_REPL_NODE_MODULE_DIRS", "NODE_REPL_TRUSTED_CODE_PATHS":
		parts := strings.Split(value, ";")
		for i, path := range parts {
			if strings.EqualFold(path, filepath.Join(old, "node_modules")) {
				parts[i] = filepath.Join(p.bin, "node_modules")
			}
		}
		return strings.Join(parts, ";")
	case "CODEX_CLI_PATH":
		if strings.EqualFold(value, filepath.Join(p.source, "codex.exe")) {
			return p.cli
		}
	}
	return value
}

func loadPlugin(home, version string) (map[string]any, error) {
	base := filepath.Join(home, "plugins", "cache", "openai-bundled", "unified-computer-use")
	if version == "" || filepath.Base(version) != version || !filepath.IsLocal(version) || version == "." {
		return nil, fmt.Errorf("missing plugin version")
	}
	b, err := os.ReadFile(filepath.Join(base, version, ".mcp.json"))
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(b, []byte{0xef, 0xbb, 0xbf})))
	dec.UseNumber()
	var wrapper struct {
		Servers map[string]map[string]any `json:"mcpServers"`
	}
	if err = dec.Decode(&wrapper); err != nil {
		return nil, err
	}
	return wrapper.Servers["cua_repl"], nil
}

func pluginArg(home, version string, p paths) (string, error) {
	def, err := loadPlugin(home, version)
	if err != nil {
		return "", err
	}
	cmd, _ := def["command"].(string)
	src, ok := packageRoot(cmd)
	if !ok || !strings.EqualFold(src, p.source) || def["enabled"] == false {
		return "", nil
	}
	env, ok := def["env"].(map[string]any)
	if !ok {
		return "", fmt.Errorf("missing plugin environment")
	}
	// Never put credentials from custom servers on the process command line.
	for key, val := range env {
		upper := strings.ToUpper(key)
		for _, suffix := range []string{"_TOKEN", "_PASSWORD", "_SECRET", "_API_KEY"} {
			if strings.HasSuffix(upper, suffix) {
				return "", fmt.Errorf("skipping nonstandard plugin environment")
			}
		}
		if str, ok := val.(string); ok {
			env[key] = p.mapped(key, str)
		}
	}
	def["command"] = filepath.Join(p.bin, "node_repl.exe")
	// A plugin transport cannot be partially overridden. Keep its current args,
	// env_vars, dynamic pipe, tool allowlist, and browser-access requirement.
	return literal(def)
}

func off(b *bool) bool { return b != nil && !*b }

func overrides(home, local string) ([]string, error) {
	raw, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var config settings
	if err = toml.Unmarshal(raw, &config); err != nil {
		return nil, fmt.Errorf("cannot parse the current Codex configuration")
	}
	node := config.Servers["node_repl"]
	vendor, ok := packageRoot(node.Command)
	if !ok {
		return nil, nil
	} // respect user-supplied paths or an upstream fix
	p, err := resolve(vendor, local)
	if err != nil {
		return nil, err
	}
	args := []string{}
	if !off(node.Enabled) {
		args = append(args, "-c", "mcp_servers.node_repl.command="+strconv.Quote(filepath.Join(p.bin, "node_repl.exe")))
		for _, key := range []string{"NODE_REPL_NODE_PATH", "NODE_REPL_NODE_MODULE_DIRS", "NODE_REPL_TRUSTED_CODE_PATHS", "CODEX_CLI_PATH"} {
			val := node.Env[key]
			if mapped := p.mapped(key, val); mapped != val {
				args = append(args, "-c", "mcp_servers.node_repl.env."+key+"="+strconv.Quote(mapped))
			}
		}
	}
	plugs, exists := config.Plugins[plugin]
	_, userDefined := config.Servers["cua_repl"]
	if exists && !userDefined && !off(plugs.Enabled) && !off(plugs.Servers["cua_repl"].Enabled) {
		def, err := pluginArg(home, node.Env["BROWSER_USE_CODEX_APP_VERSION"], p)
		if err != nil {
			return args, err
		}
		if def != "" {
			args = append(args, "-c", "mcp_servers.cua_repl="+def)
		}
	}
	return args, nil
}

func needsRuntime(args []string) bool {
	if len(args) == 0 {
		return true
	}
	switch args[0] {
	case "--version", "-V", "--help", "-h", "help", "login", "logout", "update",
		"completion", "features", "sandbox", "app", "exec-server", "plugin",
		"archive", "unarchive", "delete", "migrate-rollouts", "migrate-nfs-db":
		return false
	case "mcp":
		return len(args) > 1 && (args[1] == "list" || args[1] == "get")
	}
	return true
}

func isolate(args, runtime []string) []string {
	// Don't re-enable a plugin the caller explicitly turned off. Keep any
	// existing CLI overrides last and leave prompts and subcommands intact.
	for i, arg := range args {
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-c") && !strings.HasPrefix(arg, "--config") {
			continue
		}
		assignment := strings.TrimPrefix(strings.TrimPrefix(arg, "--config="), "-c")
		if (arg == "-c" || arg == "--config") && i+1 < len(args) {
			assignment = args[i+1]
		}
		key, _, _ := strings.Cut(assignment, "=")
		key = strings.TrimSpace(key)
		if strings.HasPrefix(key, "plugins."+plugin+".") || strings.HasPrefix(key, "mcp_servers.cua_repl") || key == "features.plugins" {
			for j := 0; j+1 < len(runtime); j += 2 {
				if strings.HasPrefix(runtime[j+1], "mcp_servers.cua_repl=") {
					runtime = runtime[:j]
					break
				}
			}
		}
	}
	return append(runtime, args...)
}

func run() error {
	user, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	local := os.Getenv("LOCALAPPDATA")
	node := filepath.Join(os.Getenv("ProgramFiles"), "nodejs", "node.exe")
	npm := filepath.Join(os.Getenv("APPDATA"), "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
	if !filepath.IsAbs(node) || !filepath.IsAbs(npm) || !regular(node) || !regular(npm) {
		return fmt.Errorf("Node.js or npm Codex CLI is unavailable")
	}
	args := os.Args[1:]
	if needsRuntime(args) && filepath.IsAbs(local) {
		home := os.Getenv("CODEX_HOME")
		if home == "" {
			home = filepath.Join(user, ".codex")
		}
		if filepath.IsAbs(home) {
			runtime, err := overrides(home, local)
			if err != nil {
				fmt.Fprintln(os.Stderr, "Codex CLI runtime:", err)
			}
			// Keep explicit user arguments last. Avoid the cmd.exe command length limit.
			candidate := isolate(args, runtime)
			all := strings.Join(candidate, " ")
			if len(utf16.Encode([]rune(all)))+strings.Count(all, "\"")+len(npm)+len(node)+2*len(candidate) < 32500 {
				args = candidate
			} else {
				fmt.Fprintln(os.Stderr, "Codex CLI runtime: command too long, using original arguments")
			}
		}
	}
	cmd := exec.Command(node, append([]string{npm}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}

func main() {
	if err := run(); err != nil {
		if e, ok := err.(*exec.ExitError); ok {
			os.Exit(e.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "Codex CLI launcher:", err)
		os.Exit(1)
	}
}
