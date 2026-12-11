package hev.htproxy;

/**
 * libhev-socks5-tunnel.so 的 JNI 桥（tun2socks）。
 *
 * 类名 / 方法签名与上游 hev-socks5-tunnel 2.20.0 官方 AAR 内
 * hev/htproxy/TProxyService.class 完全一致（javap -s 核对过）：
 *   TProxyStartService (Ljava/lang/String;I)Z
 *   TProxyStopService  ()Z
 *   TProxyIsRunning    ()Z
 *   TProxyGetStats     ()[J
 *
 * 注意：这版 so 的 JNI_OnLoad 注册的类名是 hev/htproxy/TProxyService，
 * 不再是旧参考包的 hev/sockstun/TProxyService，且三个控制方法返回 boolean。
 * 必须 static native。返回值在调用方可以忽略。
 */
public final class TProxyService {

    static {
        System.loadLibrary("hev-socks5-tunnel");
    }

    private TProxyService() {
    }

    /** 启动 tun2socks：configPath 是 YAML 配置，fd 是 TUN 的文件描述符。 */
    public static native boolean TProxyStartService(String configPath, int fd);

    /** 停止 tun2socks。 */
    public static native boolean TProxyStopService();

    /** tun2socks 是否仍在运行。 */
    public static native boolean TProxyIsRunning();

    /** 统计信息 [tx_packets, tx_bytes, rx_packets, rx_bytes, ...]。 */
    public static native long[] TProxyGetStats();
}
