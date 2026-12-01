using System.Net;
using System.Security.Principal;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Options;

// ===========================================================================
// App-level security roles.
//
//   Viewer   – view dashboards
//   Editor   – Viewer + change how tabs look (columns, labels, formats, totals,
//              tiles, statuses, sort, tab order); changes are drafts for review
//   Admin    – Editor + data sources, queries and row limits, create/delete tabs,
//              review/publish drafts, manage connections and roles
//
// Members are AD users or groups ("CONTOSO\jsmith", "CONTOSO\BI Team"), or
// "*" for any signed-in user, listed in LiveDashboards:Security:Roles.
// Windows sign-in comes from IIS (Windows Authentication must be enabled).
//
// Rules:
//   - An empty Viewer list means anyone who can reach the site may view.
//   - While no Admin is configured, requests from the server itself
//     (http://localhost/...) are treated as Admin, so the first admin can
//     be added through the UI without editing files.
// ===========================================================================

public enum AppRole { None = 0, Viewer = 1, Editor = 2, Admin = 3 }

public sealed class SecurityOptions
{
    public RoleMembers Roles { get; set; } = new();
}

public sealed class RoleMembers
{
    public List<string> Viewer { get; set; } = [];
    public List<string> Editor { get; set; } = [];
    public List<string> Admin { get; set; } = [];
}

public sealed class RoleService(IOptionsMonitor<AppOptions> options, ILogger<RoleService> log)
{
    public RoleMembers Members => options.CurrentValue.Security?.Roles ?? new RoleMembers();

    /// <summary>The highest role the current request has.</summary>
    public AppRole RoleOf(HttpContext ctx)
    {
        var roles = Members;
        if (roles.Admin.Count == 0 && IsLocal(ctx)) return AppRole.Admin;   // first-time setup from the server itself

        var user = ctx.User;
        if (user.Identity?.IsAuthenticated == true)
        {
            if (IsMember(user, roles.Admin)) return AppRole.Admin;
            if (IsMember(user, roles.Editor)) return AppRole.Editor;
            if (IsMember(user, roles.Viewer)) return AppRole.Viewer;
        }
        return roles.Viewer.Count == 0 ? AppRole.Viewer : AppRole.None;
    }

    public bool Has(HttpContext ctx, AppRole role) => RoleOf(ctx) >= role;

    public static bool IsLocal(HttpContext ctx)
    {
        // localhost, or the server's own name/address (the request comes from one of its own IPs)
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null) return false;
        if (IPAddress.IsLoopback(ip)) return true;
        var local = ctx.Connection.LocalIpAddress;
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (local is not null && local.IsIPv4MappedToIPv6) local = local.MapToIPv4();
        return local is not null && ip.Equals(local);
    }

    /// <summary>True if the user is listed by name, belongs to a listed group, or the list contains "*".</summary>
    public bool IsMember(System.Security.Claims.ClaimsPrincipal user, IEnumerable<string> members)
    {
        var name = user.Identity?.Name;
        WindowsPrincipal? wp = OperatingSystem.IsWindows() && user.Identity is WindowsIdentity wi ? new WindowsPrincipal(wi) : null;
        foreach (var raw in members)
        {
            var m = raw?.Trim();
            if (string.IsNullOrEmpty(m)) continue;
            if (m == "*") return true;
            if (name is not null && string.Equals(name, m, StringComparison.OrdinalIgnoreCase)) return true;
            if (wp is not null && OperatingSystem.IsWindows())
            {
                try { if (wp.IsInRole(m)) return true; }
                catch (Exception ex) { log.LogDebug(ex, "Group check failed for {Member}", m); }
            }
        }
        return false;
    }
}

/// <summary>Authorization requirement: the request needs at least this role.</summary>
public sealed record RoleRequirement(AppRole Role) : IAuthorizationRequirement;

public sealed class RoleRequirementHandler(RoleService roles, IHttpContextAccessor http) : AuthorizationHandler<RoleRequirement>
{
    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, RoleRequirement requirement)
    {
        var ctx = http.HttpContext ?? context.Resource as HttpContext;
        if (ctx is not null && roles.Has(ctx, requirement.Role)) context.Succeed(requirement);
        return Task.CompletedTask;
    }
}

/// <summary>
/// Used when IIS Windows Authentication isn't enabled (or outside IIS): nobody is
/// signed in, so only open viewing and first-time setup from the server work.
/// </summary>
public sealed class NoSignInHandler(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string Scheme = "NoSignIn";
    protected override Task<AuthenticateResult> HandleAuthenticateAsync() => Task.FromResult(AuthenticateResult.NoResult());
}

public static class Policies
{
    public const string Viewer = "Viewer", Editor = "Editor", Admin = "Admin";
}
