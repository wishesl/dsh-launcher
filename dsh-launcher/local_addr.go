package main

import (
	"net"
	"sort"
	"strings"
)

// LocalAddress 是本机一个可以作为 DSH `--host` 的 IPv4 地址。
//
// 用途：实例表单里「远程访问」的监听地址下拉。手动让用户背自己的局域网 IP
// 既难填又容易填错（DSH 还拒绝通配地址），所以这里由后端枚举网卡给出候选。
type LocalAddress struct {
	IP        string `json:"ip"`
	Interface string `json:"iface"` // 网卡名（Windows 上是「以太网」「WLAN」这类）
	Kind      string `json:"kind"`  // "lan" | "vpn" | "virtual" | "other"
	Note      string `json:"note"`  // 人话提示，直接显示在下拉项里
}

// 网卡名里出现这些词就按 VPN / 虚拟网卡归类（不参与"推荐"排序）。
var (
	vpnInterfaceHints = []string{"vpn", "tap", "tun", "wireguard", "wg", "tailscale", "zerotier", "utun", "clash", "mihomo", "sing-box", "openvpn"}
	vmInterfaceHints  = []string{"vmware", "virtualbox", "vbox", "hyper-v", "vethernet", "wsl", "docker", "br-", "veth", "loopback", "npcap", "bluetooth", "蓝牙"}
)

// classifyInterface 按网卡名猜类别（只用于排序与提示，不影响可用性）。
func classifyInterface(name string) string {
	lower := strings.ToLower(name)
	for _, hint := range vmInterfaceHints {
		if strings.Contains(lower, hint) {
			return "virtual"
		}
	}
	for _, hint := range vpnInterfaceHints {
		if strings.Contains(lower, hint) {
			return "vpn"
		}
	}
	return "lan"
}

// isPrivateIPv4 判断是不是 RFC1918 私有地址（局域网设备通常只接受这一类）。
func isPrivateIPv4(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	switch {
	case v4[0] == 10:
		return true
	case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
		return true
	case v4[0] == 192 && v4[1] == 168:
		return true
	}
	return false
}

// ListLocalAddresses 列出可当 `--host` 用的本机地址：跳过回环与链路本地，
// 私有地址在前、虚拟网卡在后，同类按网卡名 / IP 排。
//
// 不过滤成"只给私有地址"：有些人的机器直接绑公网 IP，或者 VPN 给的是其它网段 —
// 列表是候选，不是白名单，界面上允许自定义输入。
func (a *App) ListLocalAddresses() []LocalAddress {
	ifaces, err := net.Interfaces()
	if err != nil {
		return []LocalAddress{}
	}
	out := make([]LocalAddress, 0, 4)
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, aerr := iface.Addrs()
		if aerr != nil {
			continue
		}
		kind := classifyInterface(iface.Name)
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			v4 := ip.To4()
			if v4 == nil || v4.IsLoopback() || v4.IsLinkLocalUnicast() || v4.IsUnspecified() {
				continue
			}
			out = append(out, LocalAddress{
				IP:        v4.String(),
				Interface: iface.Name,
				Kind:      kind,
				Note:      addressNote(kind, isPrivateIPv4(v4)),
			})
		}
	}
	sortLocalAddresses(out)
	return out
}

// sortLocalAddresses 就地排序：局域网 → VPN → 虚拟网卡，同类按 IP。
func sortLocalAddresses(list []LocalAddress) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Kind != list[j].Kind {
			return addressKindRank(list[i].Kind) < addressKindRank(list[j].Kind)
		}
		return list[i].IP < list[j].IP
	})
}

// addressKindRank 决定下拉里的顺序：局域网 → VPN → 虚拟网卡。
func addressKindRank(kind string) int {
	switch kind {
	case "lan":
		return 0
	case "vpn":
		return 1
	default:
		return 2
	}
}

// addressNote 是下拉项后面那句人话。
func addressNote(kind string, private bool) string {
	switch kind {
	case "vpn":
		return "VPN / 隧道网卡（远程设备走 VPN 时用）"
	case "virtual":
		return "虚拟网卡（一般不建议）"
	default:
		if private {
			return "局域网地址（同局域网的设备可访问）"
		}
		return "非私有地址（确认它确实是本机对外地址）"
	}
}
