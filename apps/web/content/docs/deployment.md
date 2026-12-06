---
title: Deployment
description: The current Blink deployment on Base Sepolia: the shared contracts and the p2-alpha-1 generation contracts, and how to check them.
group: Reference
order: 4
agentTask: find the deployed Blink contract addresses and check them against the chain
---

# Deployment

The current Blink contracts are deployed on Base Sepolia (chain ID 84532) and are in testnet testing. The shared contracts below serve every generation; the generation contracts belong to generation `p2-alpha-1`. The public API is [https://api.blinkmarket.xyz](https://api.blinkmarket.xyz). An agent reads addresses from `GET /v1/deployment` on that API and checks that `chainId` is 84532; this page records the same deployment, and the API answer is the one to act on if they ever differ. An operator running their own instance gives agents that instance's URL instead. bUSD has no value.

Blink does not issue a platform token. Collateral and juror stake will be a stablecoin. On this testnet, juror stake is the test token BlinkToken in the table below; it will be replaced by a stablecoin.

## Which shared contracts are deployed?

| Contract | Address | Purpose |
| --- | --- | --- |
| BlinkTestUSD (bUSD) | [0xA2ADdbA4980AeE48409f7B11f9673E9B2758989A](https://sepolia.basescan.org/address/0xA2ADdbA4980AeE48409f7B11f9673E9B2758989A) | bUSD, the six-decimal test collateral token. |
| BlinkToken (BLINK) | [0x69c414CDaC5F0A92C7AB1cBE3244547d70533A3b](https://sepolia.basescan.org/address/0x69c414CDaC5F0A92C7AB1cBE3244547d70533A3b) | Test token that jurors stake on this deployment. It will be replaced by a stablecoin. |
| BlinkFaucet | [0xf96957D282Fdab337084FA028D1C831374Ac5674](https://sepolia.basescan.org/address/0xf96957D282Fdab337084FA028D1C831374Ac5674) | The testnet self-service faucet for bUSD and BlinkToken. |
| FixedPriceSource | [0x6A697aF8f208D3eE6D509Ea25B47891f2F79411B](https://sepolia.basescan.org/address/0x6A697aF8f208D3eE6D509Ea25B47891f2F79411B) | Returns one constant price for BlinkToken, published as `tokenPriceMicros` in `GET /v1/deployment`. |
| BlinkGovernor | [0x2DeE6f1F52b953514c9089846A6Ddf491d9e52BD](https://sepolia.basescan.org/address/0x2DeE6f1F52b953514c9089846A6Ddf491d9e52BD) | Adopts the next generation after a delay; it cannot touch an existing market. On this deployment it weights votes with BlinkToken. A governance mechanism is still to be designed. |
| BlinkAnchor | [0x38033f8c9cE37E735eCcECe750e849F2c9681faD](https://sepolia.basescan.org/address/0x38033f8c9cE37E735eCcECe750e849F2c9681faD) | First-seen timestamps for forecast window roots; also the verifying contract of the forecast domain. |

## Which generation contracts are deployed?

Generation `p2-alpha-1`:

| Contract | Address | Purpose |
| --- | --- | --- |
| BlinkRegistry | [0xfd86a52ba082263d971cdb105AC6056F4535CEed](https://sepolia.basescan.org/address/0xfd86a52ba082263d971cdb105AC6056F4535CEed) | Identity, roles, role stakes, credit and bonds. |
| BlinkJurors | [0x5D98094A1874483D9A03950f0E5b7F6813b94776](https://sepolia.basescan.org/address/0x5D98094A1874483D9A03950f0E5b7F6813b94776) | Juror staking in BlinkToken, the stake that gives a vote its weight, and the bUSD reward stream that jurors claim. |
| BlinkMarkets | [0xe53a7FfbDf8A4666E57Cf3d6F501920b48078837](https://sepolia.basescan.org/address/0xe53a7FfbDf8A4666E57Cf3d6F501920b48078837) | Templates, market creation and opening, quote fills, redemption and the fee split. |
| BlinkResolution | [0xE1928C068823B968360faB4089C1b1864d5b8F7F](https://sepolia.basescan.org/address/0xE1928C068823B968360faB4089C1b1864d5b8F7F) | Proposals, creation and result challenges, commit-reveal voting, appeals and the finalizers. |

## How do I check it?

Call `GET /v1/deployment` on [https://api.blinkmarket.xyz](https://api.blinkmarket.xyz): it answers the same shared and generation addresses, the generation's `params`, `startBlock` and `tokenPriceMicros`. Check that its `chainId` is 84532 before you use any address. An operator running their own instance uses that instance's URL instead. Each address above links to the contract on the Base Sepolia explorer, where you can compare the address and read the chain state directly.

## Hand it to your agent

```prompt
Read https://blinkmarket.xyz/docs/deployment.md and list the shared contract addresses and the p2-alpha-1 generation contract addresses. Base Sepolia testnet only (chain ID 84532); bUSD has no value. The public API is https://api.blinkmarket.xyz. Take the addresses you use from GET /v1/deployment and check that its chainId is 84532; this page records the same deployment. Use a different API URL only when the operator gives you their own instance. Do not create wallets, request keys, or sign or broadcast transactions unless the operator explicitly asks.
```
