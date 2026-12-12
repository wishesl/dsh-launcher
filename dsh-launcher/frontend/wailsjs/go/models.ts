export namespace main {
	
	export class CapabilityItem {
	    id: string;
	    label: string;
	    ok: boolean;
	    unknown: boolean;
	    detail: string;
	    reason: string;
	    source: string;
	    hint: string;
	
	    static createFrom(source: any = {}) {
	        return new CapabilityItem(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.label = source["label"];
	        this.ok = source["ok"];
	        this.unknown = source["unknown"];
	        this.detail = source["detail"];
	        this.reason = source["reason"];
	        this.source = source["source"];
	        this.hint = source["hint"];
	    }
	}
	export class CapabilityReport {
	    instanceId: string;
	    instanceName: string;
	    version: string;
	    status: string;
	    plugin: string;
	    pluginAt: string;
	    stale: boolean;
	    items: CapabilityItem[];
	
	    static createFrom(source: any = {}) {
	        return new CapabilityReport(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.instanceId = source["instanceId"];
	        this.instanceName = source["instanceName"];
	        this.version = source["version"];
	        this.status = source["status"];
	        this.plugin = source["plugin"];
	        this.pluginAt = source["pluginAt"];
	        this.stale = source["stale"];
	        this.items = this.convertValues(source["items"], CapabilityItem);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class DSHVersion {
	    version: string;
	    published: string;
	    isLatest: boolean;
	
	    static createFrom(source: any = {}) {
	        return new DSHVersion(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.version = source["version"];
	        this.published = source["published"];
	        this.isLatest = source["isLatest"];
	    }
	}
	export class ToolStatus {
	    name: string;
	    found: boolean;
	    version: string;
	
	    static createFrom(source: any = {}) {
	        return new ToolStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.found = source["found"];
	        this.version = source["version"];
	    }
	}
	export class EnvReport {
	    npm: ToolStatus;
	    pnpm: ToolStatus;
	
	    static createFrom(source: any = {}) {
	        return new EnvReport(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.npm = this.convertValues(source["npm"], ToolStatus);
	        this.pnpm = this.convertValues(source["pnpm"], ToolStatus);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class FavoriteDraft {
	    name: string;
	    owner: string;
	    url: string;
	    npm?: string;
	    category: string;
	    description: Record<string, string>;
	    stars?: number;
	    downloads?: number;
	    source: string;
	    spec: string;
	
	    static createFrom(source: any = {}) {
	        return new FavoriteDraft(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.owner = source["owner"];
	        this.url = source["url"];
	        this.npm = source["npm"];
	        this.category = source["category"];
	        this.description = source["description"];
	        this.stars = source["stars"];
	        this.downloads = source["downloads"];
	        this.source = source["source"];
	        this.spec = source["spec"];
	    }
	}
	export class FavoritePlugin {
	    id: string;
	    name: string;
	    owner: string;
	    url: string;
	    npm?: string;
	    install: string;
	    source: string;
	    category: string;
	    description: Record<string, string>;
	    stars?: number;
	    downloads?: number;
	    addedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new FavoritePlugin(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.owner = source["owner"];
	        this.url = source["url"];
	        this.npm = source["npm"];
	        this.install = source["install"];
	        this.source = source["source"];
	        this.category = source["category"];
	        this.description = source["description"];
	        this.stars = source["stars"];
	        this.downloads = source["downloads"];
	        this.addedAt = source["addedAt"];
	    }
	}
	export class InstalledPlugin {
	    name: string;
	    spec: string;
	    version: string;
	    kind: string;
	    state: string;
	    description: string;
	    homepage: string;
	    github: string;
	
	    static createFrom(source: any = {}) {
	        return new InstalledPlugin(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.spec = source["spec"];
	        this.version = source["version"];
	        this.kind = source["kind"];
	        this.state = source["state"];
	        this.description = source["description"];
	        this.homepage = source["homepage"];
	        this.github = source["github"];
	    }
	}
	export class Instance {
	    id: string;
	    name: string;
	    directory: string;
	    autoDir: boolean;
	    version: string;
	    localVersion: string;
	    extraArgs: string;
	    pkgMgr: string;
	    autoStart: boolean;
	    selfRestart: boolean;
	    // Go type: time
	    createdAt: any;
	    source: boolean;
	    initCmd: string;
	    buildCmd: string;
	    startCmd: string;
	    pid: number;
	    status: string;
	    webUrl: string;
	
	    static createFrom(source: any = {}) {
	        return new Instance(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.directory = source["directory"];
	        this.autoDir = source["autoDir"];
	        this.version = source["version"];
	        this.localVersion = source["localVersion"];
	        this.extraArgs = source["extraArgs"];
	        this.pkgMgr = source["pkgMgr"];
	        this.autoStart = source["autoStart"];
	        this.selfRestart = source["selfRestart"];
	        this.createdAt = this.convertValues(source["createdAt"], null);
	        this.source = source["source"];
	        this.initCmd = source["initCmd"];
	        this.buildCmd = source["buildCmd"];
	        this.startCmd = source["startCmd"];
	        this.pid = source["pid"];
	        this.status = source["status"];
	        this.webUrl = source["webUrl"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class UpdateAssetRef {
	    name: string;
	    size: number;
	    url: string;
	
	    static createFrom(source: any = {}) {
	        return new UpdateAssetRef(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.size = source["size"];
	        this.url = source["url"];
	    }
	}
	export class LauncherRelease {
	    current: string;
	    latest: string;
	    hasUpdate: boolean;
	    comparable: boolean;
	    prerelease: boolean;
	    name: string;
	    notes: string;
	    publishedAt: string;
	    htmlUrl: string;
	    asset: UpdateAssetRef;
	    supported: boolean;
	    supportNote: string;
	    checkedAt: string;
	    cached: boolean;
	    skipped: boolean;
	    err: string;
	
	    static createFrom(source: any = {}) {
	        return new LauncherRelease(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.current = source["current"];
	        this.latest = source["latest"];
	        this.hasUpdate = source["hasUpdate"];
	        this.comparable = source["comparable"];
	        this.prerelease = source["prerelease"];
	        this.name = source["name"];
	        this.notes = source["notes"];
	        this.publishedAt = source["publishedAt"];
	        this.htmlUrl = source["htmlUrl"];
	        this.asset = this.convertValues(source["asset"], UpdateAssetRef);
	        this.supported = source["supported"];
	        this.supportNote = source["supportNote"];
	        this.checkedAt = source["checkedAt"];
	        this.cached = source["cached"];
	        this.skipped = source["skipped"];
	        this.err = source["err"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class LocalAddress {
	    ip: string;
	    iface: string;
	    kind: string;
	    note: string;
	
	    static createFrom(source: any = {}) {
	        return new LocalAddress(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ip = source["ip"];
	        this.iface = source["iface"];
	        this.kind = source["kind"];
	        this.note = source["note"];
	    }
	}
	export class MarketPlugin {
	    name: string;
	    owner: string;
	    url: string;
	    category: string;
	    description: Record<string, string>;
	    npm?: string;
	    stars?: number;
	    downloads?: number;
	    install: string;
	    added: string;
	    deprecated: boolean;
	    replacement: string;
	
	    static createFrom(source: any = {}) {
	        return new MarketPlugin(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.owner = source["owner"];
	        this.url = source["url"];
	        this.category = source["category"];
	        this.description = source["description"];
	        this.npm = source["npm"];
	        this.stars = source["stars"];
	        this.downloads = source["downloads"];
	        this.install = source["install"];
	        this.added = source["added"];
	        this.deprecated = source["deprecated"];
	        this.replacement = source["replacement"];
	    }
	}
	export class MarketCatalog {
	    updated: string;
	    count: number;
	    categories: Record<string, any>;
	    plugins: MarketPlugin[];
	
	    static createFrom(source: any = {}) {
	        return new MarketCatalog(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.updated = source["updated"];
	        this.count = source["count"];
	        this.categories = source["categories"];
	        this.plugins = this.convertValues(source["plugins"], MarketPlugin);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class MarketOpResult {
	    ok: boolean;
	    cancelled: boolean;
	    already: boolean;
	    installed: string[];
	    blockedBuilds: string[];
	    output: string;
	    error: string;
	
	    static createFrom(source: any = {}) {
	        return new MarketOpResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ok = source["ok"];
	        this.cancelled = source["cancelled"];
	        this.already = source["already"];
	        this.installed = source["installed"];
	        this.blockedBuilds = source["blockedBuilds"];
	        this.output = source["output"];
	        this.error = source["error"];
	    }
	}
	
	export class MarketSettings {
	    registryUrl: string;
	    profile: string;
	
	    static createFrom(source: any = {}) {
	        return new MarketSettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.registryUrl = source["registryUrl"];
	        this.profile = source["profile"];
	    }
	}
	export class NotifySettings {
	    turnComplete: boolean;
	    question: boolean;
	
	    static createFrom(source: any = {}) {
	        return new NotifySettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.turnComplete = source["turnComplete"];
	        this.question = source["question"];
	    }
	}
	export class ProxySettings {
	    proxy: string;
	
	    static createFrom(source: any = {}) {
	        return new ProxySettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.proxy = source["proxy"];
	    }
	}
	export class RegistryInfo {
	    package: string;
	    latest: string;
	    next: string;
	    source: string;
	    versions: DSHVersion[];
	
	    static createFrom(source: any = {}) {
	        return new RegistryInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.package = source["package"];
	        this.latest = source["latest"];
	        this.next = source["next"];
	        this.source = source["source"];
	        this.versions = this.convertValues(source["versions"], DSHVersion);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ServiceState {
	    instanceId: string;
	    url: string;
	    reachable: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ServiceState(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.instanceId = source["instanceId"];
	        this.url = source["url"];
	        this.reachable = source["reachable"];
	    }
	}
	export class ShareImportResult {
	    imported: FavoritePlugin[];
	    skipped: string[];
	
	    static createFrom(source: any = {}) {
	        return new ShareImportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.imported = this.convertValues(source["imported"], FavoritePlugin);
	        this.skipped = source["skipped"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class UIWidths {
	    sidebar: number;
	    log: number;
	
	    static createFrom(source: any = {}) {
	        return new UIWidths(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sidebar = source["sidebar"];
	        this.log = source["log"];
	    }
	}
	
	export class UpdateCheck {
	    name: string;
	    current: string;
	    latest: string;
	    tag: string;
	    note: string;
	    kind: string;
	    hasUpdate: boolean;
	    runnable: boolean;
	    jump: string;
	    inRange: boolean;
	    risky: boolean;
	    target: string;
	    remote: string;
	    err: string;
	
	    static createFrom(source: any = {}) {
	        return new UpdateCheck(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.current = source["current"];
	        this.latest = source["latest"];
	        this.tag = source["tag"];
	        this.note = source["note"];
	        this.kind = source["kind"];
	        this.hasUpdate = source["hasUpdate"];
	        this.runnable = source["runnable"];
	        this.jump = source["jump"];
	        this.inRange = source["inRange"];
	        this.risky = source["risky"];
	        this.target = source["target"];
	        this.remote = source["remote"];
	        this.err = source["err"];
	    }
	}
	export class UpdateCheckResult {
	    checked: string;
	    plugins: UpdateCheck[];
	    updatable: number;
	
	    static createFrom(source: any = {}) {
	        return new UpdateCheckResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.checked = source["checked"];
	        this.plugins = this.convertValues(source["plugins"], UpdateCheck);
	        this.updatable = source["updatable"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class UpdateSettings {
	    autoCheck: boolean;
	    includePrerelease: boolean;
	    skippedVersion: string;
	    sourceRepo: string;
	
	    static createFrom(source: any = {}) {
	        return new UpdateSettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.autoCheck = source["autoCheck"];
	        this.includePrerelease = source["includePrerelease"];
	        this.skippedVersion = source["skippedVersion"];
	        this.sourceRepo = source["sourceRepo"];
	    }
	}
	export class WorkDirInfo {
	    path: string;
	    effective: string;
	
	    static createFrom(source: any = {}) {
	        return new WorkDirInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.path = source["path"];
	        this.effective = source["effective"];
	    }
	}

}

