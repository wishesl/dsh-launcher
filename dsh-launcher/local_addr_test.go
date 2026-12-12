package main

import (
	"net"
	"testing"
)

func TestClassifyInterface(t *testing.T) {
	cases := map[string]string{
		"以太网":             "lan",
		"WLAN":            "lan",
		"WireGuard":       "vpn",
		"Tailscale":       "vpn",
		"vEthernet (WSL)": "virtual",
		"VMware Network":  "virtual",
		"docker0":         "virtual",
		"蓝牙网络连接":          "virtual",
	}
	for name, want := range cases {
		if got := classifyInterface(name); got != want {
			t.Errorf("classifyInterface(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestIsPrivateIPv4(t *testing.T) {
	cases := map[string]bool{
		"192.168.1.20": true,
		"10.0.0.5":     true,
		"172.16.0.1":   true,
		"172.31.255.1": true,
		"172.32.0.1":   false,
		"8.8.8.8":      false,
		"127.0.0.1":    false, // 回环不是私有局域网地址（调用方另外过滤）
	}
	for ip, want := range cases {
		if got := isPrivateIPv4(net.ParseIP(ip)); got != want {
			t.Errorf("isPrivateIPv4(%q) = %v, want %v", ip, got, want)
		}
	}
}

// 下拉里的顺序就是"推荐顺序"：局域网在前，VPN / 虚拟网卡在后。
func TestSortLocalAddresses(t *testing.T) {
	list := []LocalAddress{
		{IP: "10.8.0.2", Interface: "WireGuard", Kind: "vpn"},
		{IP: "192.168.1.20", Interface: "以太网", Kind: "lan"},
		{IP: "172.17.0.1", Interface: "docker0", Kind: "virtual"},
		{IP: "192.168.1.21", Interface: "WLAN", Kind: "lan"},
	}
	sortLocalAddresses(list)
	want := []string{"192.168.1.20", "192.168.1.21", "10.8.0.2", "172.17.0.1"}
	for i, ip := range want {
		if list[i].IP != ip {
			t.Fatalf("sortLocalAddresses 第 %d 项 = %q（%q），want %q", i, list[i].IP, list[i].Kind, ip)
		}
	}
}

// 真机也要能枚举出东西（构建机上通常至少一块网卡）；枚举失败时返回空切片而不是 nil，
// 前端下拉才好判"没有可选项"。
func TestListLocalAddressesShape(t *testing.T) {
	app := &App{}
	list := app.ListLocalAddresses()
	if list == nil {
		t.Fatal("ListLocalAddresses 不该返回 nil（前端按数组处理）")
	}
	for _, addr := range list {
		if addr.IP == "" || addr.Interface == "" || addr.Kind == "" || addr.Note == "" {
			t.Errorf("地址项字段不全: %+v", addr)
		}
		if net.ParseIP(addr.IP).IsLoopback() {
			t.Errorf("回环地址不该出现在候选里: %+v", addr)
		}
	}
}
