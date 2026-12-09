import { installInternetGuard } from "./internet-guard.utils";

// Integration specs reach their containers on loopback and Docker over its socket, never the internet.
installInternetGuard();
