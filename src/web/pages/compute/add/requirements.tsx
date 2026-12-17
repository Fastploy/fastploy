import {
    IconArrowUpRight,
    IconBinaryTreeFilled,
    IconBoxFilled,
    IconDeviceDesktopFilled,
    IconDeviceFloppyFilled,
    IconKeyFilled,
    IconPuzzleFilled,
    IconShieldCheckFilled,
    IconSitemapFilled,
    IconStack2Filled,
    IconWorldFilled,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { ServerRole } from "@/shared/model/server-info.model";
import { ProductIcon } from "@/web/components/custom/product-icons";

/**
 * What a Server needs for its roles: what the installer's preflight checks (`agent/internal/preflight`, which is the
 * rule; the disk is loop mode's 20 GiB of Volumes above its reserve, `volumes.Reserve`), and the ports its roles
 * need open at the hosting provider.
 */
export function Requirements({ roles, first = false }: { roles: readonly ServerRole[]; first?: boolean }) {
    const web = roles.includes("ingress");
    const ports: [string, string, string, string][] = [
        ...(web
            ? ([
                  ["80, 443", "TCP", "The internet", "Web traffic to the Compute's domains"],
                  ["443", "UDP", "The internet", "Web traffic to the Compute's domains"],
                  ["10000–65535", "TCP, UDP", "The internet", "Apps' public ports, unless one asks for its own"],
              ] as [string, string, string, string][])
            : []),
        ["51820", "UDP", first ? "Servers you add later" : "Its other Servers", "The private network between Servers"],
    ];
    return (
        <div className="cp-reqs">
            <div className="list-group">
                <div className="cp-req-head">The Server</div>
                <Fact icon={<IconDeviceDesktopFilled />} name="OS" value="Ubuntu 24.04 or 26.04 on amd64 or arm64" />
                <Fact icon={<IconKeyFilled />} name="Access" value="root" />
                <Fact icon={<ProductIcon.cpu />} name="CPU" value="2 CPUs" />
                <Fact icon={<IconStack2Filled />} name="Memory" value="4 GB" />
                <Fact
                    icon={<IconDeviceFloppyFilled />}
                    name="Free disk"
                    value={
                        <>
                            at least {roles.includes("build") ? "60 GiB free" : "40 GiB free"} on an ext4 or XFS root
                            disk, more on a larger disk
                        </>
                    }
                />
            </div>
            <div className="list-group">
                <div className="cp-req-head">
                    Open at your hosting provider <span className="for">in its firewall or security group</span>
                </div>
                <table className="cp-ports">
                    <thead>
                        <tr>
                            <th scope="col">Port</th>
                            <th scope="col">Protocol</th>
                            <th scope="col">From</th>
                            <th scope="col">Why</th>
                        </tr>
                    </thead>
                    <tbody>
                        {ports.map(([port, protocol, from, why]) => (
                            <tr key={`${port}-${protocol}`}>
                                <td className="mono">{port}</td>
                                <td>{protocol}</td>
                                <td>{from}</td>
                                <td>{why}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <div className="list-group">
                <div className="cp-req-head">
                    Fastploy checks these for you <span className="for">the installer names what to fix</span>
                </div>
                <Fact icon={<IconShieldCheckFilled />} name="ufw" value="Turned off: Fastploy's firewall replaces it" />
                <Fact
                    icon={<IconPuzzleFilled />}
                    name="Free ports"
                    value={
                        <>
                            TCP <span className="mono">80, 443, 5432, 6379, 6543, 27017</span> · UDP{" "}
                            <span className="mono">443</span>
                        </>
                    }
                />
                <Fact icon={<IconWorldFilled />} name="Port 53" value="Not bound on every address" />
                <Fact
                    icon={<IconSitemapFilled />}
                    name="Addresses"
                    value={
                        <>
                            No network of the Server inside <span className="mono">10.42.0.0/16</span>
                        </>
                    }
                />
                <Fact icon={<IconArrowUpRight />} name="Outbound" value="HTTPS and WSS on 443 to Fastploy" />
                <Fact icon={<IconBoxFilled />} name="Docker" value="No Docker needed; one already installed can stay" />
                <Fact icon={<IconBinaryTreeFilled />} name="Between Servers" value="UDP 51820 open to each other" />
            </div>
        </div>
    );
}

function Fact({ icon, name, value }: { icon: ReactNode; name: string; value: ReactNode }) {
    return (
        <div className="cp-req">
            <span className="k" aria-hidden="true">
                {icon}
            </span>
            <span className="n">{name}</span>
            <span className="v">{value}</span>
        </div>
    );
}
