const core = "https://github.com/MYT-Core/MYT"
const tag = "v1.1.1-mainnet"
const releaseUrl = core + "/releases/tag/" + tag
const assetBase = core + "/releases/download/" + tag + "/"

export const mytConfig = {
  links: {
    githubRepo: "https://github.com/MYT-Core",
    core,
    whitepaperRepo: "https://github.com/MYT-Core/MYT-Whitepaper",
    whitepaperPdf: "/MYT_Whitepaper_v1.5.pdf",
    explorerMainnet: "https://explorer.myt-coin.com/",
    explorerTestnet: "https://testnet-explorer.myt-coin.com/",
    machineRepo: "https://github.com/MYT-Core/MYT-Machine",
    machineRelease: "https://github.com/MYT-Core/MYT-Machine/releases/tag/v0.6.0",
    discord: "https://discord.gg/nuWjx7kvqp",
    bitcointalk: "https://bitcointalk.org/index.php?topic=5577468.0",
  },
  mainnetRelease: {
    tag,
    releaseUrl,
    signing: {
      fingerprint: "23A9 FA9F A90F 2901 6A3C  9A40 E3DD A543 E9DE 9A03",
      publicKeyUrl: assetBase + "MYT_RELEASE_PUBKEY.asc",
      checksumsUrl: assetBase + "SHA256SUMS.txt",
      signatureUrl: assetBase + "SHA256SUMS.txt.asc",
    },
    assets: [
      {
        platform: "Windows",
        format: "x86-64 · ZIP",
        url: assetBase + "myt-v1.1.1-mainnet-win64.zip",
        sha256: "95d7448fdca63a32e37a77429f1b8a736db0ebf8e03460d10957f935a03b0015",
      },
      {
        platform: "Linux",
        format: "x86-64 · TAR.GZ",
        url: assetBase + "myt-v1.1.1-mainnet-linux-x86_64.tar.gz",
        sha256: "d3171ad4ed7afabad324c3387fb13dea33abfa5b7bc343e197395dce4b464c7e",
      },
    ],
  },
  whitepaperVersion: "v1.5",
  specs: [
    { label: "Proof of work", value: "RandomX" },
    { label: "Block target", value: "60 seconds" },
    { label: "Maximum supply", value: "21,000,000 MYT" },
    { label: "Ring size", value: "16" },
    { label: "Mainnet ports", value: "39080 (P2P) · 39081 (RPC)" },
    { label: "Halving interval", value: "2,102,400 blocks" },
  ],
} as const
