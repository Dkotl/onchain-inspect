import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import { connection } from "./connect_rpc.js";

export const pumpSdk = new OnlinePumpSdk(connection);
