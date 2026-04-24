import { RESTClient, Wallet, MnemonicKey } from "@initia/initia.js";
import dotenv from "dotenv";

dotenv.config();

const {
  ADMIN_MNEMONIC,
  INITIA_REST_URL
} = process.env;

if (!ADMIN_MNEMONIC) {
  throw new Error("ADMIN_MNEMONIC env var is missing");
}

export const restClient = new RESTClient(INITIA_REST_URL || "https://rest.testnet.initia.xyz");

const key = new MnemonicKey({ mnemonic: ADMIN_MNEMONIC });
export const adminWallet = new Wallet(restClient, key);
export const adminAddress = key.accAddress;

export const DOJO_MODULE_ADDRESS = process.env.DOJO_MODULE_ADDRESS || "0xCAFE";
export const USDC_ADDR = process.env.USDC_METADATA_ADDR || "0xUSDC";
