using System.Data;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Options;

// ===========================================================================
// Dashboard editor – server side.
//
//  Editor (business power users): change how a tab looks – titles, columns,
//             labels, formats, totals, tiles, statuses, sort, tab order. Their
//             saves are DRAFTS; the live dashboards don't change. The data
//             settings (id, connection, query, row limit, refresh interval,
//             key column) always stay as the live tab has them.
//  Admin (DB admins / analysts): everything an editor can do, plus write SQL
//             queries, pick connections, set row limits and refresh intervals,
//             create and delete tabs, review drafts (before/after) and publish
//             or reject them, publish directly, manage connections and roles.
//
// Publishing writes appsettings.json (the running app reloads it within
// seconds). Every write is checked against the version the editor loaded and
// keeps a timestamped backup in App_Data\config-backups. Drafts live in
// App_Data\drafts, decisions in App_Data\review-log.jsonl.
// ===========================================================================

public static class SecurityEnv
{
    /// <summary>True when IIS has Windows Authentication enabled for this app (ANCM tells us via an environment variable).</summary>
    public static bool WindowsAuth { get; } =
        (Environment.GetEnvironmentVariable("ASPNETCORE_IIS_HTTPAUTH") ?? "").Contains("windows", StringComparison.OrdinalIgnoreCase);
}

public sealed class ConfigConflictException()
    : Exception("The configuration was changed by someone else since you loaded it. Reload and try again.");

public sealed class EditorValidationException(string message) : Exception(message);

// ---------------------------------------------------------------------------
// appsettings.json read/write
// ---------------------------------------------------------------------------
public sealed class ConfigStore(IWebHostEnvironment env, IConfiguration configuration, ILogger<ConfigStore> log)
{
    private readonly SemaphoreSlim _lock = new(1, 1);
    private static readonly JsonDocumentOptions ReadOptions = new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true };
    private static readonly JsonSerializerOptions WriteOptions = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public string FilePath => Path.Combine(env.ContentRootPath, "appsettings.json");
    public string DataDir => Path.Combine(env.ContentRootPath, "App_Data");
    public string EnvironmentName => env.EnvironmentName;
    public string ContentRoot => env.ContentRootPath;

    public static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text)))[..16];

    public static JsonObject Parse(string text) =>
        JsonNode.Parse(text, documentOptions: ReadOptions) as JsonObject
        ?? throw new InvalidDataException("appsettings.json doesn't contain a JSON object.");

    public async Task<(JsonObject Root, string Version)> ReadAsync()
    {
        var text = await File.ReadAllTextAsync(FilePath);
        return (Parse(text), Hash(text));
    }

    /// <summary>True if the app may write appsettings.json (installer option -EnableEditor).</summary>
    public bool CanWrite()
    {
        try { using var fs = new FileStream(FilePath, FileMode.Open, FileAccess.Write, FileShare.ReadWrite); return true; }
        catch (UnauthorizedAccessException) { return false; }
        catch (IOException) { return false; }
    }

    /// <summary>
    /// Applies a change to appsettings.json. If <paramref name="expectedVersion"/> is given and the
    /// file changed since then, throws ConfigConflictException. Returns the new version.
    /// </summary>
    public async Task<string> UpdateAsync(string? expectedVersion, string who, string what, Action<JsonObject> change)
    {
        await _lock.WaitAsync();
        try
        {
            var text = await File.ReadAllTextAsync(FilePath);
            if (!string.IsNullOrEmpty(expectedVersion) && Hash(text) != expectedVersion) throw new ConfigConflictException();

            var root = Parse(text);
            change(root);
            var newText = root.ToJsonString(WriteOptions) + Environment.NewLine;

            var backups = Path.Combine(DataDir, "config-backups");
            Directory.CreateDirectory(backups);
            var backup = Path.Combine(backups, $"appsettings.{DateTime.Now:yyyyMMdd-HHmmss-fff}.json");
            await File.WriteAllTextAsync(backup, text);
            foreach (var old in new DirectoryInfo(backups).GetFiles("appsettings.*.json").OrderByDescending(f => f.Name).Skip(100))
                old.Delete();                                                    // keep the latest 100

            var bytes = Encoding.UTF8.GetBytes(newText);
            await using (var fs = new FileStream(FilePath, FileMode.Truncate, FileAccess.Write, FileShare.Read))
                await fs.WriteAsync(bytes);

            // Load the finished file now, rather than relying only on the file watcher, which can
            // catch the file half-written and leave the app with an empty configuration.
            ConfigReloadGuard.ReloadNow(configuration, log);

            log.LogInformation("Configuration changed by {User}: {What} (backup {Backup})", who, what, Path.GetFileName(backup));
            return Hash(newText);
        }
        finally { _lock.Release(); }
    }
}

// ---------------------------------------------------------------------------
// JSON helpers (configuration keys are case-insensitive, JsonObject keys aren't)
// ---------------------------------------------------------------------------
public static class Cfg
{
    public static JsonNode? Get(JsonObject o, string name)
    {
        foreach (var kv in o) if (string.Equals(kv.Key, name, StringComparison.OrdinalIgnoreCase)) return kv.Value;
        return null;
    }

    public static JsonObject Obj(JsonObject parent, string name)
    {
        foreach (var kv in parent)
            if (string.Equals(kv.Key, name, StringComparison.OrdinalIgnoreCase) && kv.Value is JsonObject found) return found;
        var created = new JsonObject();
        Set(parent, name, created);
        return created;
    }

    public static JsonArray Arr(JsonObject parent, string name)
    {
        foreach (var kv in parent)
            if (string.Equals(kv.Key, name, StringComparison.OrdinalIgnoreCase) && kv.Value is JsonArray found) return found;
        var created = new JsonArray();
        Set(parent, name, created);
        return created;
    }

    /// <summary>Sets a property, replacing an existing one whose name differs only in case.</summary>
    public static void Set(JsonObject o, string name, JsonNode? value)
    {
        var existing = o.Select(kv => kv.Key).FirstOrDefault(k => string.Equals(k, name, StringComparison.OrdinalIgnoreCase));
        if (existing is not null) o.Remove(existing);
        o[name] = value;
    }

    public static string? Str(JsonNode? node, string name) =>
        node is JsonObject o && Get(o, name) is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    public static int IndexOfDashboard(JsonArray dashboards, string id)
    {
        for (var i = 0; i < dashboards.Count; i++)
            if (string.Equals(Str(dashboards[i], "Id"), id, StringComparison.OrdinalIgnoreCase)) return i;
        return -1;
    }

    public static JsonArray Dashboards(JsonObject root) => Arr(Obj(root, "LiveDashboards"), "Dashboards");
}

// ---------------------------------------------------------------------------
// Drafts and the review log
// ---------------------------------------------------------------------------
public sealed class Draft
{
    /// <summary>Key: the live tab id it changes (lower-case), the new id for a new tab, or "__order__".</summary>
    public string Id { get; set; } = "";
    /// <summary>save | delete | order</summary>
    public string Kind { get; set; } = "save";
    public string? OriginalId { get; set; }
    public string? TargetId { get; set; }
    public JsonObject? Dashboard { get; set; }
    public List<string>? Order { get; set; }
    /// <summary>The live value when the draft was made (tab object, or list of ids), for the before/after view.</summary>
    public JsonNode? Base { get; set; }
    public string Author { get; set; } = "";
    public DateTime CreatedUtc { get; set; }
    public string? Note { get; set; }
}

public sealed class DraftStore(ConfigStore config)
{
    private static readonly JsonSerializerOptions Options = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly SemaphoreSlim _lock = new(1, 1);
    private string Dir => Path.Combine(config.DataDir, "drafts");
    private string LogPath => Path.Combine(config.DataDir, "review-log.jsonl");

    private static string FileKey(string key) => Regex.Replace(key.ToLowerInvariant(), "[^a-z0-9_-]", "_");

    public async Task<List<Draft>> ListAsync()
    {
        if (!Directory.Exists(Dir)) return [];
        var list = new List<Draft>();
        foreach (var f in Directory.GetFiles(Dir, "*.json"))
        {
            try { if (JsonSerializer.Deserialize<Draft>(await File.ReadAllTextAsync(f), Options) is { } d) list.Add(d); }
            catch (JsonException) { /* skip a damaged draft file */ }
        }
        return list.OrderBy(d => d.CreatedUtc).ToList();
    }

    public async Task<Draft?> GetAsync(string id)
    {
        var path = Path.Combine(Dir, FileKey(id) + ".json");
        return File.Exists(path) ? JsonSerializer.Deserialize<Draft>(await File.ReadAllTextAsync(path), Options) : null;
    }

    /// <summary>Saves a draft, replacing any pending draft for the same tab.</summary>
    public async Task SaveAsync(Draft d)
    {
        await _lock.WaitAsync();
        try
        {
            Directory.CreateDirectory(Dir);
            d.Id = FileKey(d.Id);
            await File.WriteAllTextAsync(Path.Combine(Dir, d.Id + ".json"), JsonSerializer.Serialize(d, Options));
        }
        finally { _lock.Release(); }
    }

    public Task DeleteAsync(string id)
    {
        var path = Path.Combine(Dir, FileKey(id) + ".json");
        if (File.Exists(path)) File.Delete(path);
        return Task.CompletedTask;
    }

    public async Task LogAsync(string action, Draft d, string who, string? note)
    {
        Directory.CreateDirectory(config.DataDir);
        var entry = new JsonObject
        {
            ["Utc"] = DateTime.UtcNow.ToString("o"),
            ["Action"] = action,                    // published | rejected | discarded | published-direct
            ["Kind"] = d.Kind,
            ["Tab"] = d.TargetId ?? d.OriginalId ?? d.Id,
            ["Author"] = d.Author,
            ["By"] = who,
            ["Note"] = note,
        };
        await File.AppendAllTextAsync(LogPath, entry.ToJsonString() + Environment.NewLine);
    }

    public async Task<List<JsonNode>> RecentAsync(int count)
    {
        if (!File.Exists(LogPath)) return [];
        var lines = await File.ReadAllLinesAsync(LogPath);
        return lines.Reverse().Where(l => !string.IsNullOrWhiteSpace(l)).Take(count)
            .Select(l => { try { return JsonNode.Parse(l); } catch (JsonException) { return null; } })
            .Where(n => n is not null).Select(n => n!).ToList();
    }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------
public sealed record DescribeRequest(string? Connection, string? Query);
public sealed record SaveRequest(string? Version, string? OriginalId, JsonObject? Dashboard, bool Publish = false, string? Note = null);
public sealed record DeleteRequest(string? Version, string? Id, bool Publish = false, string? Note = null);
public sealed record OrderRequest(string? Version, List<string>? Ids, bool Publish = false, string? Note = null);
public sealed record ReviewRequest(string? Note);
public sealed record RolesRequest(string? Version, RoleMembers? Roles);
public sealed record ResolveRequest(string? Name);
public sealed record ConnectionRequest(string? Version, string? OriginalName, string? Name, string? ConnectionString);
public sealed record ConnectionNameRequest(string? Version, string? Name);
public sealed record ConnectionTestRequest(string? Name, string? ConnectionString);

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
public static class EditorApi
{
    private const string Masked = "********";

    /// <summary>Data settings only an Admin may change. An Editor's save always keeps the live tab's values.</summary>
    private static readonly string[] AdminOnlySettings =
        { "Id", "Connection", "Query", "ChangeQuery", "MaxRows", "MaxRowsOrderBy", "KeyField", "PollMs", "DatesAreUtc" };
    private static readonly Regex IdPattern = new("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", RegexOptions.Compiled);
    private static readonly HashSet<string> Formats = new(StringComparer.OrdinalIgnoreCase)
        { "text", "number", "currency", "percent", "date", "datetime", "status", "boolean", "multiline" };
    private static readonly HashSet<string> Aggregates = new(StringComparer.OrdinalIgnoreCase)
        { "count", "distinct", "sum", "avg", "min", "max" };
    private static readonly JsonSerializerOptions ReadDto = new() { PropertyNameCaseInsensitive = true };
    private static readonly JsonSerializerOptions WriteDto = new()
        { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static string Who(HttpContext ctx) =>
        ctx.User.Identity?.IsAuthenticated == true ? ctx.User.Identity!.Name ?? "unknown" : RoleService.IsLocal(ctx) ? "local administrator" : "anonymous";

    /// <summary>Runs a handler and turns the usual failures into clear HTTP answers.</summary>
    private static async Task<IResult> Guard(Func<Task<IResult>> body)
    {
        try { return await body(); }
        catch (ConfigConflictException ex) { return Results.Conflict(new { error = ex.Message }); }
        catch (EditorValidationException ex) { return Results.BadRequest(new { error = ex.Message }); }
        catch (UnauthorizedAccessException) { return CannotWrite(); }
        catch (IOException ex) when (ex is not FileNotFoundException) { return Results.Problem($"The settings file couldn't be written: {ex.Message}", statusCode: 500); }
    }

    private static IResult CannotWrite() => Results.Problem(
        "The app isn't allowed to write its settings (appsettings.json / App_Data). " +
        "Re-run Install-IIS.ps1 with -EnableEditor to allow the editor to save.", statusCode: 500);

    public static void MapEditorApi(this WebApplication app)
    {
        // ---------------------------------------------------------------- who am I
        app.MapGet("/api/me", (HttpContext ctx, RoleService roles, bool? signin) =>
        {
            var authenticated = ctx.User.Identity?.IsAuthenticated == true;
            if (signin == true && !authenticated && SecurityEnv.WindowsAuth) return Results.Challenge();
            var role = roles.RoleOf(ctx);
            var m = roles.Members;
            return Results.Ok(new
            {
                Name = authenticated ? ctx.User.Identity!.Name : null,
                Role = role.ToString(),
                CanView = role >= AppRole.Viewer,
                CanEdit = role >= AppRole.Editor,
                CanAdmin = role >= AppRole.Admin,
                SignInAvailable = SecurityEnv.WindowsAuth,
                EditorsConfigured = m.Editor.Count + m.Admin.Count > 0,
                AdminsConfigured = m.Admin.Count > 0,
                FirstTimeSetup = m.Admin.Count == 0 && RoleService.IsLocal(ctx),
            });
        });

        var editor = app.MapGroup("/api/editor").RequireAuthorization(Policies.Editor);
        var admin = app.MapGroup("/api/admin").RequireAuthorization(Policies.Admin);

        // ---------------------------------------------------------------- editor: state
        editor.MapGet("/state", (HttpContext ctx, ConfigStore store, DraftStore drafts, RoleService roles, IConfiguration config) => Guard(async () =>
        {
            var (root, version) = await store.ReadAsync();
            var warnings = new List<string>();
            if (!store.CanWrite())
                warnings.Add("The app can't write appsettings.json yet, so publishing will fail. Re-run Install-IIS.ps1 with -EnableEditor.");
            var envFile = Path.Combine(store.ContentRoot, $"appsettings.{store.EnvironmentName}.json");
            if (File.Exists(envFile) && File.ReadAllText(envFile).Contains("\"Dashboards\"", StringComparison.OrdinalIgnoreCase))
                warnings.Add($"appsettings.{store.EnvironmentName}.json also defines dashboards and overrides what the editor publishes.");
            if (SettingsCheck.MisnamedSection(root) is { } wrong)
                warnings.Add($"appsettings.json has tabs under \"{wrong}\", which the app ignores: the section must be named \"LiveDashboards\". Rename it and merge any second \"LiveDashboards\" section into it.");
            if (!SecurityEnv.WindowsAuth)
                warnings.Add("IIS Windows Authentication is off, so nobody can sign in; only first-time setup from the server works. Re-run Install-IIS.ps1 with -EnableEditor.");

            return Results.Ok(new
            {
                Version = version,
                Me = new { Name = Who(ctx), Role = roles.RoleOf(ctx).ToString() },
                AppTitle = Cfg.Str(Cfg.Obj(root, "LiveDashboards"), "Title") ?? "Live Dashboards",
                Connections = config.GetSection("ConnectionStrings").GetChildren().Select(c => c.Key).OrderBy(k => k).ToList(),
                Dashboards = Cfg.Dashboards(root).DeepClone(),
                Drafts = await drafts.ListAsync(),
                Decisions = await drafts.RecentAsync(25),
                Warnings = warnings,
            });
        }));

        // ---------------------------------------------------------------- admin: inspect any SQL query
        admin.MapPost("/describe", (DescribeRequest req, IConfiguration config, CancellationToken ct) => Guard(async () =>
        {
            var name = req.Connection?.Trim();
            var query = req.Query?.Trim().TrimEnd(';');
            if (string.IsNullOrEmpty(name) || config.GetConnectionString(name) is not { } cs)
                throw new EditorValidationException("Choose one of the existing connections.");
            if (string.IsNullOrEmpty(query)) throw new EditorValidationException("Enter a SQL query.");
            return await DescribeAsync(cs, query, ct);
        }));

        // ---------------------------------------------------------------- editor: columns + sample of an existing tab
        // Runs only the query saved on the live tab – editors can't run their own SQL.
        editor.MapGet("/tabs/{id}/sample", (string id, ConfigStore store, IConfiguration config, CancellationToken ct) => Guard(async () =>
        {
            var (root, _) = await store.ReadAsync();
            var live = Cfg.Dashboards(root);
            var index = Cfg.IndexOfDashboard(live, id);
            if (index < 0) return Results.NotFound(new { error = $"There's no published tab '{id}'." });
            var tab = live[index]!;
            if (config.GetConnectionString(Cfg.Str(tab, "Connection") ?? "") is not { } cs)
                throw new EditorValidationException("This tab's connection no longer exists. Ask an admin to fix it.");
            return await DescribeAsync(cs, (Cfg.Str(tab, "Query") ?? "").Trim().TrimEnd(';'), ct);
        }));

        // ---------------------------------------------------------------- editor: save (draft) / admin: publish
        editor.MapPost("/save", (SaveRequest req, HttpContext ctx, ConfigStore store, DraftStore drafts, RoleService roles, IConfiguration config) => Guard(async () =>
        {
            if (req.Dashboard is null) throw new EditorValidationException("Nothing to save.");
            var (root, _) = await store.ReadAsync();
            var live = Cfg.Dashboards(root);
            var origIndex = req.OriginalId is null ? -1 : Cfg.IndexOfDashboard(live, req.OriginalId);
            var isAdmin = roles.Has(ctx, AppRole.Admin);
            var input = (JsonObject)req.Dashboard.DeepClone();
            if (!isAdmin)
            {
                if (origIndex < 0) throw new EditorValidationException("Only an admin can create a new tab.");
                // Editors change presentation only: the data settings always come from the live tab.
                KeepLiveDataSettings(input, (JsonObject)live[origIndex]!);
            }
            var dashboard = Normalize(input, live, req.OriginalId, config);
            var id = Cfg.Str(dashboard, "Id")!;

            if (req.Publish && isAdmin)
            {
                var version = await store.UpdateAsync(req.Version, Who(ctx), $"published tab '{id}'", r => Upsert(r, req.OriginalId, dashboard));
                var stale = new Draft { Id = req.OriginalId ?? id, Kind = "save", TargetId = id, Author = Who(ctx) };
                await drafts.DeleteAsync(stale.Id);
                await drafts.LogAsync("published-direct", stale, Who(ctx), req.Note);
                return Results.Ok(new { Published = true, Version = version });
            }

            await drafts.SaveAsync(new Draft
            {
                Id = origIndex >= 0 ? req.OriginalId! : id,
                Kind = "save",
                OriginalId = origIndex >= 0 ? req.OriginalId : null,
                TargetId = id,
                Dashboard = dashboard,
                Base = origIndex >= 0 ? live[origIndex]!.DeepClone() : null,
                Author = Who(ctx),
                CreatedUtc = DateTime.UtcNow,
                Note = req.Note,
            });
            return Results.Ok(new { Published = false });
        }));

        // Deleting a tab is an Admin decision and takes effect directly.
        admin.MapPost("/delete", (DeleteRequest req, HttpContext ctx, ConfigStore store, DraftStore drafts) => Guard(async () =>
        {
            var id = req.Id?.Trim() ?? "";
            var (root, _) = await store.ReadAsync();
            var live = Cfg.Dashboards(root);
            if (Cfg.IndexOfDashboard(live, id) < 0)
            {
                await drafts.DeleteAsync(id);            // an unpublished new tab: just drop its draft
                return Results.Ok(new { Published = false, Removed = true });
            }
            var version = await store.UpdateAsync(req.Version, Who(ctx), $"deleted tab '{id}'", r => RemoveDashboard(r, id));
            var d = new Draft { Id = id, Kind = "delete", TargetId = id, Author = Who(ctx) };
            await drafts.DeleteAsync(id);
            await drafts.LogAsync("published-direct", d, Who(ctx), req.Note);
            return Results.Ok(new { Published = true, Version = version });
        }));

        editor.MapPost("/order", (OrderRequest req, HttpContext ctx, ConfigStore store, DraftStore drafts, RoleService roles) => Guard(async () =>
        {
            var ids = req.Ids ?? [];
            var (root, _) = await store.ReadAsync();
            var current = Cfg.Dashboards(root).Select(n => Cfg.Str(n, "Id") ?? "").ToList();
            if (req.Publish && roles.Has(ctx, AppRole.Admin))
            {
                var version = await store.UpdateAsync(req.Version, Who(ctx), "reordered tabs", r => Reorder(r, ids));
                var d = new Draft { Id = "__order__", Kind = "order", Author = Who(ctx) };
                await drafts.DeleteAsync("__order__");
                await drafts.LogAsync("published-direct", d, Who(ctx), req.Note);
                return Results.Ok(new { Published = true, Version = version });
            }
            await drafts.SaveAsync(new Draft
            {
                Id = "__order__", Kind = "order", Order = ids, Base = new JsonArray(current.Select(i => (JsonNode?)JsonValue.Create(i)).ToArray()),
                Author = Who(ctx), CreatedUtc = DateTime.UtcNow, Note = req.Note,
            });
            return Results.Ok(new { Published = false });
        }));

        editor.MapPost("/drafts/{id}/discard", (string id, HttpContext ctx, DraftStore drafts) => Guard(async () =>
        {
            if (await drafts.GetAsync(id) is not { } d) return Results.NotFound(new { error = "That draft no longer exists." });
            await drafts.DeleteAsync(id);
            await drafts.LogAsync("discarded", d, Who(ctx), null);
            return Results.Ok(new { });
        }));

        // ---------------------------------------------------------------- admin: review queue
        admin.MapPost("/drafts/{id}/publish", (string id, ReviewRequest req, HttpContext ctx, ConfigStore store, DraftStore drafts, IConfiguration config) => Guard(async () =>
        {
            if (await drafts.GetAsync(id) is not { } d) return Results.NotFound(new { error = "That draft no longer exists." });
            string version;
            switch (d.Kind)
            {
                case "save":
                    var (root, _) = await store.ReadAsync();
                    var live = Cfg.Dashboards(root);
                    var input = (JsonObject)(d.Dashboard ?? throw new EditorValidationException("The draft is empty.")).DeepClone();
                    // Drafts change presentation only. If an admin changed the tab's data settings after the
                    // draft was made, keep the admin's current values rather than the ones the draft saw.
                    var liveIndex = d.OriginalId is null ? -1 : Cfg.IndexOfDashboard(live, d.OriginalId);
                    if (liveIndex >= 0) KeepLiveDataSettings(input, (JsonObject)live[liveIndex]!);
                    var dashboard = Normalize(input, live, d.OriginalId, config);   // re-validate against today's settings
                    version = await store.UpdateAsync(null, Who(ctx), $"published draft for '{d.TargetId}' by {d.Author}", r => Upsert(r, d.OriginalId, dashboard));
                    break;
                case "delete":
                    version = await store.UpdateAsync(null, Who(ctx), $"published deletion of '{d.TargetId}' by {d.Author}", r => RemoveDashboard(r, d.TargetId ?? ""));
                    break;
                case "order":
                    version = await store.UpdateAsync(null, Who(ctx), $"published tab order by {d.Author}", r => Reorder(r, d.Order ?? []));
                    break;
                default: throw new EditorValidationException($"Unknown draft kind '{d.Kind}'.");
            }
            await drafts.DeleteAsync(id);
            await drafts.LogAsync("published", d, Who(ctx), req.Note);
            return Results.Ok(new { Version = version });
        }));

        admin.MapPost("/drafts/{id}/reject", (string id, ReviewRequest req, HttpContext ctx, DraftStore drafts) => Guard(async () =>
        {
            if (await drafts.GetAsync(id) is not { } d) return Results.NotFound(new { error = "That draft no longer exists." });
            await drafts.DeleteAsync(id);
            await drafts.LogAsync("rejected", d, Who(ctx), req.Note);
            return Results.Ok(new { });
        }));

        // ---------------------------------------------------------------- admin: connections
        admin.MapGet("/connections", (ConfigStore store) => Guard(async () =>
        {
            var (root, version) = await store.ReadAsync();
            var dashboards = Cfg.Dashboards(root);
            var list = Cfg.Obj(root, "ConnectionStrings").Select(kv => new
            {
                Name = kv.Key,
                ConnectionString = Mask(kv.Value is JsonValue v && v.TryGetValue<string>(out var s) ? s : ""),
                UsedBy = dashboards.Where(dd => string.Equals(Cfg.Str(dd, "Connection"), kv.Key, StringComparison.OrdinalIgnoreCase))
                                   .Select(dd => Cfg.Str(dd, "Title") ?? Cfg.Str(dd, "Id")).ToList(),
            }).OrderBy(c => c.Name).ToList();
            return Results.Ok(new { Version = version, Connections = list });
        }));

        admin.MapPost("/connections", (ConnectionRequest req, HttpContext ctx, ConfigStore store) => Guard(async () =>
        {
            var name = req.Name?.Trim() ?? "";
            if (!Regex.IsMatch(name, "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"))
                throw new EditorValidationException("Connection names use letters, digits, '.', '-' and '_' (no spaces).");
            var version = await store.UpdateAsync(req.Version, Who(ctx), $"saved connection '{name}'", root =>
            {
                var cs = Cfg.Obj(root, "ConnectionStrings");
                var original = req.OriginalName?.Trim();
                var previous = original is null ? null : Cfg.Str(cs, original);
                if (original is null && Cfg.Get(cs, name) is not null) throw new EditorValidationException($"A connection named '{name}' already exists.");
                var value = Unmask(req.ConnectionString ?? "", previous);
                if (original is not null && !string.Equals(original, name, StringComparison.OrdinalIgnoreCase))
                {
                    if (Cfg.Get(cs, name) is not null) throw new EditorValidationException($"A connection named '{name}' already exists.");
                    var oldKey = cs.Select(kv => kv.Key).First(k => string.Equals(k, original, StringComparison.OrdinalIgnoreCase));
                    cs.Remove(oldKey);
                    foreach (var dd in Cfg.Dashboards(root).OfType<JsonObject>())            // keep tabs pointing at the renamed connection
                        if (string.Equals(Cfg.Str(dd, "Connection"), original, StringComparison.OrdinalIgnoreCase)) Cfg.Set(dd, "Connection", name);
                }
                Cfg.Set(cs, name, value);
            });
            return Results.Ok(new { Version = version });
        }));

        admin.MapPost("/connections/delete", (ConnectionNameRequest req, HttpContext ctx, ConfigStore store) => Guard(async () =>
        {
            var name = req.Name?.Trim() ?? "";
            var version = await store.UpdateAsync(req.Version, Who(ctx), $"deleted connection '{name}'", root =>
            {
                var users = Cfg.Dashboards(root).Where(dd => string.Equals(Cfg.Str(dd, "Connection"), name, StringComparison.OrdinalIgnoreCase)).ToList();
                if (users.Count > 0)
                    throw new EditorValidationException($"'{name}' is used by {string.Join(", ", users.Select(u => Cfg.Str(u, "Title")))}. Point those tabs at another connection first.");
                var cs = Cfg.Obj(root, "ConnectionStrings");
                var key = cs.Select(kv => kv.Key).FirstOrDefault(k => string.Equals(k, name, StringComparison.OrdinalIgnoreCase))
                          ?? throw new EditorValidationException($"There's no connection named '{name}'.");
                cs.Remove(key);
            });
            return Results.Ok(new { Version = version });
        }));

        admin.MapPost("/connections/test", (ConnectionTestRequest req, ConfigStore store, CancellationToken ct) => Guard(async () =>
        {
            var (root, _) = await store.ReadAsync();
            var previous = string.IsNullOrWhiteSpace(req.Name) ? null : Cfg.Str(Cfg.Obj(root, "ConnectionStrings"), req.Name.Trim());
            var value = Unmask(req.ConnectionString ?? previous ?? "", previous);
            try
            {
                var b = new SqlConnectionStringBuilder(value) { ConnectTimeout = 10 };
                await using var conn = new SqlConnection(b.ConnectionString);
                await conn.OpenAsync(ct);
                await using var cmd = new SqlCommand("SELECT @@SERVERNAME, DB_NAME(), SUSER_SNAME()", conn);
                await using var r = await cmd.ExecuteReaderAsync(ct);
                await r.ReadAsync(ct);
                return Results.Ok(new { Ok = true, Server = r.IsDBNull(0) ? "" : r.GetString(0), Database = r.IsDBNull(1) ? "" : r.GetString(1), Login = r.IsDBNull(2) ? "" : r.GetString(2) });
            }
            catch (Exception ex) when (ex is SqlException or ArgumentException or InvalidOperationException)
            {
                return Results.Ok(new { Ok = false, Error = ex.Message });
            }
        }));

        // ---------------------------------------------------------------- admin: roles
        admin.MapGet("/security", (HttpContext ctx, ConfigStore store, RoleService roles) => Guard(async () =>
        {
            var (_, version) = await store.ReadAsync();
            var m = roles.Members;
            return Results.Ok(new { Version = version, Me = Who(ctx), Roles = new { m.Viewer, m.Editor, m.Admin }, SignInAvailable = SecurityEnv.WindowsAuth });
        }));

        admin.MapPost("/security", (RolesRequest req, HttpContext ctx, ConfigStore store, RoleService roles) => Guard(async () =>
        {
            static List<string> Clean(List<string>? l) => (l ?? []).Select(s => s?.Trim() ?? "").Where(s => s.Length > 0)
                .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var viewer = Clean(req.Roles?.Viewer); var editorList = Clean(req.Roles?.Editor); var adminList = Clean(req.Roles?.Admin);
            if (adminList.Count == 0) throw new EditorValidationException("Keep at least one Admin.");
            if (!RoleService.IsLocal(ctx) && !roles.IsMember(ctx.User, adminList))
                throw new EditorValidationException("This change would remove your own Admin access. Keep yourself (or a group you're in) in the Admin role.");

            var version = await store.UpdateAsync(req.Version, Who(ctx), "changed security roles", root =>
            {
                var r = Cfg.Obj(Cfg.Obj(Cfg.Obj(root, "LiveDashboards"), "Security"), "Roles");
                Cfg.Set(r, "Viewer", new JsonArray(viewer.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()));
                Cfg.Set(r, "Editor", new JsonArray(editorList.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()));
                Cfg.Set(r, "Admin", new JsonArray(adminList.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()));
            });
            return Results.Ok(new { Version = version });
        }));

        // Search Active Directory for users and groups (Security page picker).
        admin.MapGet("/directory", async (string? q, ILogger<ConfigStore> log) =>
        {
            q = (q ?? "").Trim();
            if (q.Length < 2) return Results.Ok(new { Available = true, Results = Array.Empty<object>() });
            if (!OperatingSystem.IsWindows()) return Results.Ok(new { Available = false, Results = Array.Empty<object>(), Message = "Directory search only works on Windows." });
            try
            {
                var found = await Task.Run(() => DirectorySearch.Find(q, 25)).WaitAsync(TimeSpan.FromSeconds(8));
                return Results.Ok(new { Available = true, Results = found });
            }
            catch (TimeoutException)
            {
                return Results.Ok(new { Available = false, Results = Array.Empty<object>(), Message = "Active Directory didn't answer in time." });
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Directory search failed for {Query}", q);
                return Results.Ok(new { Available = false, Results = Array.Empty<object>(), Message = "Active Directory can't be searched from this server (is it joined to the domain?)." });
            }
        });

        admin.MapPost("/resolve", async (ResolveRequest req) =>
        {
            var name = req.Name?.Trim() ?? "";
            if (name == "*") return Results.Ok(new { Ok = (bool?)true, Display = "Any signed-in user" });
            if (!OperatingSystem.IsWindows()) return Results.Ok(new { Ok = (bool?)null, Display = "Can't check names on this server" });
            try
            {
                // AD lookups can hang when a domain controller can't be reached: give up after 5 s.
                var sid = await Task.Run(() => (SecurityIdentifier)new NTAccount(name).Translate(typeof(SecurityIdentifier)))
                                    .WaitAsync(TimeSpan.FromSeconds(5));
                return Results.Ok(new { Ok = (bool?)true, Display = $"Found ({sid.Value})" });
            }
            catch (TimeoutException)
            {
                return Results.Ok(new { Ok = (bool?)null, Display = "Active Directory didn't answer in time" });
            }
            catch (Exception ex) when (ex is IdentityNotMappedException or SystemException)
            {
                return Results.Ok(new { Ok = (bool?)false, Display = "Not found in Active Directory" });
            }
        });
    }

    // ---------------------------------------------------------------- helpers
    /// <summary>Validates a tab from the editor and returns it in the standard appsettings shape.</summary>
    private static JsonObject Normalize(JsonObject input, JsonArray live, string? originalId, IConfiguration config)
    {
        DashboardOptions d;
        try { d = input.Deserialize<DashboardOptions>(ReadDto) ?? throw new EditorValidationException("The tab is empty."); }
        catch (JsonException ex) { throw new EditorValidationException($"The tab couldn't be read: {ex.Message}"); }

        d.Id = d.Id?.Trim() ?? "";
        if (!IdPattern.IsMatch(d.Id)) throw new EditorValidationException("Id: use letters, digits, '-' and '_' only (no spaces), starting with a letter or digit.");
        if (string.IsNullOrWhiteSpace(d.Title)) throw new EditorValidationException("Title is required.");
        if (string.IsNullOrWhiteSpace(d.Connection) || config.GetConnectionString(d.Connection) is null)
            throw new EditorValidationException("Choose one of the existing connections.");
        if (string.IsNullOrWhiteSpace(d.Query)) throw new EditorValidationException("Query is required.");
        if (string.IsNullOrWhiteSpace(d.KeyField)) throw new EditorValidationException("Choose a key column (a value that's unique for each row).");
        if (d.Fields.Count == 0 || !d.Fields.Any(f => f.Grid)) throw new EditorValidationException("Add at least one column to the grid.");
        foreach (var f in d.Fields)
        {
            if (string.IsNullOrWhiteSpace(f.Field)) throw new EditorValidationException("Every column needs a field name.");
            if (!Formats.Contains(f.Format)) throw new EditorValidationException($"'{f.Field}': unknown format '{f.Format}'.");
            if (!string.IsNullOrWhiteSpace(f.Aggregate) && !Aggregates.Contains(f.Aggregate))
                throw new EditorValidationException($"'{f.Field}': unknown aggregate '{f.Aggregate}'.");
            if (string.IsNullOrWhiteSpace(f.Aggregate)) f.Aggregate = null;
            if (string.IsNullOrWhiteSpace(f.Label)) f.Label = null;
        }
        foreach (var s in d.Summary)
            if (!Aggregates.Contains(s.Agg)) throw new EditorValidationException($"Tile '{s.Label}': unknown aggregation '{s.Agg}'.");
        if (d.ShortTitle is { Length: > 4 }) d.ShortTitle = d.ShortTitle[..4];
        if (string.IsNullOrWhiteSpace(d.ShortTitle)) d.ShortTitle = null;

        for (var i = 0; i < live.Count; i++)
        {
            var otherId = Cfg.Str(live[i], "Id");
            if (string.Equals(otherId, d.Id, StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(otherId, originalId, StringComparison.OrdinalIgnoreCase))
                throw new EditorValidationException($"Another tab already uses the id '{d.Id}'.");
        }
        return (JsonObject)JsonSerializer.SerializeToNode(d, WriteDto)!;
    }

    /// <summary>Replaces the admin-only data settings in <paramref name="input"/> with the live tab's values.</summary>
    private static void KeepLiveDataSettings(JsonObject input, JsonObject liveTab)
    {
        foreach (var key in AdminOnlySettings)
        {
            var existing = input.Select(kv => kv.Key).FirstOrDefault(k => string.Equals(k, key, StringComparison.OrdinalIgnoreCase));
            if (existing is not null) input.Remove(existing);
            if (Cfg.Get(liveTab, key) is { } value) input[key] = value.DeepClone();
        }
    }

    /// <summary>Columns (with suggested formats) and up to 25 sample rows for a query, run as the dashboard will run it.</summary>
    private static async Task<IResult> DescribeAsync(string connectionString, string query, CancellationToken ct)
    {
        var columns = new List<object>();
        var rows = new List<Dictionary<string, object?>>();
        try
        {
            await using var conn = new SqlConnection(connectionString);
            await conn.OpenAsync(ct);

            // Describe the query wrapped the way the dashboard runs it, so ORDER BY without TOP,
            // unnamed or duplicate columns show up now rather than after publishing.
            await using (var cmd = new SqlCommand("sys.sp_describe_first_result_set", conn) { CommandType = CommandType.StoredProcedure, CommandTimeout = 30 })
            {
                cmd.Parameters.Add("@tsql", SqlDbType.NVarChar, -1).Value = $"SELECT * FROM ({query}) AS q";
                await using var r = await cmd.ExecuteReaderAsync(ct);
                int oName = r.GetOrdinal("name"), oType = r.GetOrdinal("system_type_name"),
                    oNull = r.GetOrdinal("is_nullable"), oHidden = r.GetOrdinal("is_hidden");
                while (await r.ReadAsync(ct))
                {
                    if (!r.IsDBNull(oHidden) && r.GetBoolean(oHidden)) continue;
                    var col = r.IsDBNull(oName) ? "" : r.GetString(oName);
                    var type = r.IsDBNull(oType) ? "" : r.GetString(oType);
                    columns.Add(new { Name = col, SqlType = type, Nullable = !r.IsDBNull(oNull) && r.GetBoolean(oNull), Format = SuggestFormat(col, type) });
                }
            }

            await using (var cmd = new SqlCommand($"SELECT TOP (25) * FROM ({query}) AS q", conn) { CommandTimeout = 30 })
            await using (var r = await cmd.ExecuteReaderAsync(ct))
            {
                var defaults = new DashboardOptions();
                while (await r.ReadAsync(ct))
                {
                    var row = new Dictionary<string, object?>(r.FieldCount);
                    for (var i = 0; i < r.FieldCount; i++) row[r.GetName(i)] = RowRepository.ReadValue(r, i, defaults);
                    rows.Add(row);
                }
            }
        }
        catch (SqlException ex) { return Results.UnprocessableEntity(new { error = ex.Message }); }
        return Results.Ok(new { Columns = columns, Rows = rows });
    }

    private static void Upsert(JsonObject root, string? originalId, JsonObject dashboard)
    {
        var arr = Cfg.Dashboards(root);
        var index = originalId is null ? -1 : Cfg.IndexOfDashboard(arr, originalId);
        var node = dashboard.DeepClone();
        if (index >= 0) arr[index] = node; else arr.Add(node);
    }

    private static void RemoveDashboard(JsonObject root, string id)
    {
        var arr = Cfg.Dashboards(root);
        var index = Cfg.IndexOfDashboard(arr, id);
        if (index >= 0) arr.RemoveAt(index);
    }

    private static void Reorder(JsonObject root, List<string> ids)
    {
        var arr = Cfg.Dashboards(root);
        var items = arr.Select(n => n!.DeepClone()).ToList();
        var ordered = ids.Select(id => items.FirstOrDefault(n => string.Equals(Cfg.Str(n, "Id"), id, StringComparison.OrdinalIgnoreCase)))
                         .Where(n => n is not null).Select(n => n!).ToList();
        ordered.AddRange(items.Where(n => !ordered.Contains(n)));        // tabs not in the list keep their place at the end
        arr.Clear();
        foreach (var n in ordered) arr.Add(n);
    }

    private static string Mask(string cs)
    {
        try
        {
            var b = new SqlConnectionStringBuilder(cs);
            if (!string.IsNullOrEmpty(b.Password)) b.Password = Masked;
            return b.ConnectionString;
        }
        catch (ArgumentException) { return Regex.Replace(cs, @"(?i)(password|pwd)\s*=\s*[^;]*", "$1=" + Masked); }
    }

    /// <summary>Puts the stored password back when the admin left the masked placeholder in place.</summary>
    private static string Unmask(string cs, string? previous)
    {
        if (!cs.Contains(Masked)) return cs;
        try
        {
            var b = new SqlConnectionStringBuilder(cs);
            var old = previous is null ? null : new SqlConnectionStringBuilder(previous);
            if (b.Password == Masked) b.Password = old?.Password ?? "";
            return b.ConnectionString;
        }
        catch (ArgumentException ex) { throw new EditorValidationException($"The connection string isn't valid: {ex.Message}"); }
    }

    /// <summary>A sensible display format from the column's SQL type and name.</summary>
    private static string SuggestFormat(string name, string sqlType)
    {
        var t = sqlType.ToLowerInvariant();
        var n = name.ToLowerInvariant();
        var money = Regex.IsMatch(n, "amount|amt|cost|price|budget|spent|paid|committed|revenue|balance|value|total");
        if (t.StartsWith("money") || t.StartsWith("smallmoney")) return "currency";
        if (t.StartsWith("decimal") || t.StartsWith("numeric") || t.StartsWith("float") || t.StartsWith("real"))
            return money ? "currency" : "number";
        if (t is "int" or "bigint" or "smallint" or "tinyint") return "number";
        if (t == "date") return "date";
        if (t.StartsWith("datetime") || t.StartsWith("smalldatetime")) return "datetime";
        if (t == "bit") return "boolean";
        var len = Regex.Match(t, @"\((\d+)\)");
        if (t.Contains("(max)") || t is "text" or "ntext" || (len.Success && int.Parse(len.Groups[1].Value) > 255)) return "multiline";
        if (n.Contains("status")) return "status";
        return "text";
    }
}


/// <summary>Active Directory lookup for the Security page: users and groups matching a name.</summary>
[System.Runtime.Versioning.SupportedOSPlatform("windows")]
internal static class DirectorySearch
{
    public sealed record Entry(string Account, string Name, string Kind, string? Detail);

    public static List<Entry> Find(string text, int max)
    {
        var t = text.Contains('\\') ? text[(text.LastIndexOf('\\') + 1)..] : text;     // "CONTOSO\\pet" -> "pet"
        var q = Escape(t.Trim());
        // ANR ("ambiguous name resolution") matches display name, first/last name, account name and e-mail.
        var filter = $"(&(|(&(objectCategory=person)(objectClass=user))(objectCategory=group))(|(anr={q})(sAMAccountName={q}*)))";
        using var root = new System.DirectoryServices.DirectoryEntry();          // the server's own domain
        using var searcher = new System.DirectoryServices.DirectorySearcher(root, filter,
            ["objectSid", "sAMAccountName", "displayName", "objectClass", "department", "title", "mail", "description", "userAccountControl"])
        {
            SizeLimit = max,
            ClientTimeout = TimeSpan.FromSeconds(6),
            ServerTimeLimit = TimeSpan.FromSeconds(5),
        };
        var list = new List<Entry>();
        using var results = searcher.FindAll();
        foreach (System.DirectoryServices.SearchResult r in results)
        {
            string? Prop(string n) => r.Properties[n] is { Count: > 0 } v ? v[0]?.ToString() : null;
            var classes = r.Properties["objectClass"].Cast<object>().Select(o => o.ToString()).ToList();
            var isGroup = classes.Contains("group", StringComparer.OrdinalIgnoreCase);
            if (!isGroup && int.TryParse(Prop("userAccountControl"), out var uac) && (uac & 2) != 0) continue;   // disabled account
            var sam = Prop("sAMAccountName") ?? "";
            string account;
            try
            {
                var sidBytes = (byte[])r.Properties["objectSid"][0]!;
                account = new SecurityIdentifier(sidBytes, 0).Translate(typeof(NTAccount)).Value;   // DOMAIN\name
            }
            catch { account = sam; }
            var detail = isGroup ? Prop("description")
                : string.Join(" · ", new[] { Prop("title"), Prop("department"), Prop("mail") }.Where(x => !string.IsNullOrWhiteSpace(x)));
            list.Add(new Entry(account, Prop("displayName") ?? sam, isGroup ? "Group" : "User", string.IsNullOrWhiteSpace(detail) ? null : detail));
        }
        return list.OrderBy(e => e.Kind == "Group" ? 1 : 0).ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    // RFC 4515 escaping for LDAP filter values.
    private static string Escape(string s)
    {
        var sb = new StringBuilder();
        foreach (var c in s)
            sb.Append(c switch { '\\' => "\\5c", '*' => "\\2a", '(' => "\\28", ')' => "\\29", '\0' => "\\00", _ => c.ToString() });
        return sb.ToString();
    }
}


/// <summary>
/// Keeps a bad configuration reload from emptying the app. ASP.NET Core reloads appsettings.json when
/// it changes; if that read fails (file half-written, or briefly locked by antivirus, backup or an
/// editor), it replaces the settings with nothing, and every tab disappears until the next change.
/// After each reload this checks that the tabs are still there when the file on disk has them, and
/// reloads again if not.
/// </summary>
public sealed class ConfigReloadGuard(IConfiguration configuration, IWebHostEnvironment env, ILogger<ConfigReloadGuard> log) : IHostedService
{
    private IDisposable? _subscription;
    private int _checking;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _subscription = Microsoft.Extensions.Primitives.ChangeToken.OnChange(configuration.GetReloadToken, () => _ = CheckAsync());
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) { _subscription?.Dispose(); return Task.CompletedTask; }

    private static bool LoadedHasTabs(IConfiguration c) => c.GetSection("LiveDashboards:Dashboards").GetChildren().Any();

    private bool FileHasTabs()
    {
        try
        {
            var path = Path.Combine(env.ContentRootPath, "appsettings.json");
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var node = System.Text.Json.Nodes.JsonNode.Parse(fs, documentOptions: new() { CommentHandling = System.Text.Json.JsonCommentHandling.Skip, AllowTrailingCommas = true });
            var live = node?.AsObject().FirstOrDefault(p => string.Equals(p.Key, "LiveDashboards", StringComparison.OrdinalIgnoreCase)).Value as System.Text.Json.Nodes.JsonObject;
            var tabs = live?.FirstOrDefault(p => string.Equals(p.Key, "Dashboards", StringComparison.OrdinalIgnoreCase)).Value as System.Text.Json.Nodes.JsonArray;
            return tabs is { Count: > 0 };
        }
        catch { return false; }   // can't read it right now either; the retry below covers that
    }

    private async Task CheckAsync()
    {
        if (Interlocked.Exchange(ref _checking, 1) == 1) return;
        try
        {
            for (var attempt = 1; attempt <= 10; attempt++)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(500 * attempt));
                if (LoadedHasTabs(configuration) || !FileHasTabs()) return;
                log.LogWarning("Settings reload came back without any tabs although appsettings.json has them (attempt {Attempt}); reloading again.", attempt);
                ReloadNow(configuration, log);
            }
            log.LogError("appsettings.json has tabs but they couldn't be loaded. Check that the file is valid JSON, or recycle the app pool.");
        }
        finally { Interlocked.Exchange(ref _checking, 0); }
    }

    public static void ReloadNow(IConfiguration configuration, ILogger log)
    {
        try { (configuration as IConfigurationRoot)?.Reload(); }
        catch (Exception ex) { log.LogWarning(ex, "Reloading settings failed"); }
    }
}
