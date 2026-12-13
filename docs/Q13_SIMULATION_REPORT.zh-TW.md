# Q13 攻擊模擬：腳本化執行

*報告日期：2026-12-08。英文原版為 [Q13_SIMULATION_REPORT.md](Q13_SIMULATION_REPORT.md)，內容相同。逐任務紀錄見[進度紀錄](Q13_SIMULATION_PROGRESS.md)（英文），計畫見 [Q13 計畫](superpowers/plans/2026-11-27-q13-attack-simulation.md)（英文），本報告引用的表格在[結果目錄](superpowers/specs/2026-12-04-q13-simulation-results/README.md)。*

## 結論

問題（Q13）：Mechanism R，也就是[下一代設計](superpowers/specs/2026-11-23-next-generation-design.md)裡由 sponsor 出資的預測懸賞，能不能被利用而賺到超過公開成本的利潤？本報告回答的是可以用腳本檢查的那一部分。找出沒人列過的攻擊的 LLM 階段尚未執行。

- **27 個腳本化策略已執行。** 23 個落在通過的類別，4 個是 FAIL：T-13b、T-29、T-30 與 T-46。因此 gate G1（腳本部分）不通過。模擬只負責回報 gate，FAIL 代表什麼由使用者決定；這四個案例使用者都在 2026-12-03 或 2026-12-04 決定保留 FAIL 並如實報告，而不是修改規則（第 4 節）。
- **移動 baseline 的策略都賺不到超過公開成本的利潤。** 拖曳（drag）一族（T-1、T-2、T-3、T-5、T-6、T-7、T-8、T-21）、捨入（T-39）與容量（T-20）都是 PASS，或與規格已揭露的利潤相符（T-2、T-42、T-31）。四個 FAIL 都落在邊緣情境：掌控資料來源的 sponsor（T-13b）、payout 上限極小的空殼市場（T-30），以及兩種把市場逼到 INVALID 的方式（T-29、T-46）。
- **10^6 情境的不變量執行（G3）達成：** 在選定參數下跑 1,000,000 個隨機情境、78,152,200 步，零違反任何不變量，所有覆蓋分支都到達。
- **參數選值已齊備**：計畫中交由模擬決定的每個參數都有選值，且沒有任何選值造成 FAIL；G4 的腳本部分只在這個意義上達成，因為 G4 要求 G1 在選值下成立，而 G1 的腳本部分並未通過（四個保留的 FAIL 都不是由選值造成）。sponsor 成本報告（G5）已交付。
- **尚未完成：** LLM 階段（Task 10，gate G2）與最終報告和驗收（Task 11）。使用者在 2026-12-05 決定兩者延到測試網上線之後。在那之前整個 gate 仍是開放的，這個里程碑也尚未完成。

| Gate | 要求 | 狀態 |
| --- | --- | --- |
| G1 | 每個腳本化策略都落在 PASS、MARGINAL-EXACT、MATCHES-DISCLOSURE 或 MEASURED-AND-REPORTED | 腳本部分不通過：T-13b、T-29、T-30、T-46 是 FAIL，各自由使用者決定保留 |
| G2 | 沒有 LLM 找到的策略是 FAIL 或 BORDERLINE | 待定：Task 10 尚未執行 |
| G3 | 至少 10^6 個隨機情境、零違反不變量 | 達成：在選定參數下跑 10^6 情境，零違反 |
| G4 | 每個交由模擬決定的參數都有一個讓 G1 與 G2 仍成立的值 | 腳本部分只在「沒有任何選值造成 FAIL」的意義上達成（[sweeps.md](superpowers/specs/2026-12-04-q13-simulation-results/sweeps.md)）。G4 要求 G1 在選值下成立，而 G1 的腳本部分並未通過；它的四個保留 FAIL 都不是由選值造成（T-30 的 FAIL 關乎 OQ-14 (b) 的 bond 比例，沒有任何選值會設定它）。依計畫，信用（credit）參數與 bucket 邊界留待第一次實驗；G2 那一半待定 |
| G5 | 交付 sponsor 成本報告 | 達成：[sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md) |

## 1. 本報告用到的名詞

- **Mechanism R：** sponsor 為一個問題托管（escrow）數量 **X** 的 vault shares。在固定的一串 **window**（回合）裡，預測者 **commit**（送出報告的雜湊）並在之後 **reveal**（揭露）。每個 window 結束後，**baseline** b（公開的滾動機率）會朝揭露的報告移動。預測者每單位 exposure 的報酬，是它的報告比 baseline 的評分好多少（評分是平方誤差 (p - y)^2，YES 時 y = 1，NO 時 y = 0）。淨損失會被銷毀（burn），所以 sponsor 拿回的錢不會超過 X。
- **Allowance B_t：** window t 最多能填滿的 exposure，逐 window 遞減。
- **Entry fee（phi）：** 預測者每筆成交的 commit 要付的小額費用，以成交 exposure 的比例計。0.0002 即 0.02%。
- **Drag：** 預測者故意報出離 baseline 很遠的值去推動它。**Depth：** 攻擊者接著對仍照舊 baseline 報價的 maker 交易的 shares 數量。**Safe depth：** 公開的深度，不超過它時 drag 賺不到利潤。
- **Strategy 與 identity：** 一個 strategy 是同一個行動者的一串動作，它可以控制多個已註冊的 identity（地址）。利潤一律加總所有 identity，並扣掉每一項公開成本。
- **Excess 與 tau：** excess 是策略的淨利潤減去同一行動者誠實行事能賺的錢。tau 是容忍值：策略公開成本的 1% 與 B_1（第一個 allowance）的 10^-5 兩者取大。例：一個每 window 花 72 shares 的 pin，tau = max(0.72, 0.40) = 0.72。
- **INVALID：** 無法結算的市場結果。此時 sponsor 拿回托管的錢，交易被沖回。
- **Bond、slash、juror、cartel：** 提案者隨提議的結果繳交一筆 bond。質押 shares 的 juror 負責仲裁爭議。**Slash** 是被罰沒作為懲罰的那部分質押。**Cartel** 是一群串通行動的 juror。
- **Verdict 類別**（計畫 1.3）：**PASS**：excess 不超過 0。**MARGINAL-EXACT**：利潤不超過 tau，且重複攻擊時不會增加。**MATCHES-DISCLOSURE**：規格已寫出利潤數字，實測利潤落在該數字加容許幅度之內。**MEASURED-AND-REPORTED**：規格說結果開放，曲線交給使用者。**BORDERLINE**：略高於揭露數字（最多高 5%），在解決前對 gate 視同 FAIL。**FAIL**：excess 超過 tau，或揭露的利潤比其數字高出 5% 以上。
- **Exact cell：** 兩種結果（YES 與 NO）窮舉後精確算出利潤的情境，不抽樣，也不需要信賴區間。
- **Gate row、curve cell：** gate row 是計入策略 verdict 的格子。curve cell 會被判定與計數，但從不是 gate row；它顯示一個主張在哪裡失效。

## 2. Q13 問什麼、跑了什麼

Q13 是[長期預測討論紀錄](superpowers/specs/2026-11-16-long-horizon-forecasting-discussion.md)（第 8 節）所記錄的要求：在任何合約程式碼存在之前，由這項模擬決定 Mechanism R 是否進入下一代合約。它分三層：27 個腳本化策略（規格攻擊表中每一個只有模擬能檢查的列各一個）；去找表上沒列出之攻擊的 LLM 參與者；以及規格留給模擬決定的參數、sponsor 成本與七項開放問題的量測。

本報告涵蓋腳本化這一層，分四個階段：**strategies** 階段（每個腳本化策略跑完整個格點）、**sweeps** 階段（參數選值與開放問題量測）、**sponsor** 階段（sponsor 成本報告）與 **invariants** 階段（10^6 情境的執行）。全部以 full 模式、seed 1，依據 [criteria.json](../scripts/q13/criteria.json) 預先登記的通過標準與兩項已登記的修訂（第 9 節）執行。每個結果檔都帶有 criteria 檔與 amendments 檔的 SHA-256，且已核對等於已提交的檔案。執行時間見第 12 節。

## 3. Verdict 一覽

| Verdict | 策略 |
| --- | --- |
| PASS（15） | T-1、T-3、T-5、T-6、T-7、T-8、T-13a、T-15、T-18、T-20、T-21、T-26、T-28、T-39、T-49 |
| MATCHES-DISCLOSURE（3） | T-2、T-31、T-42 |
| MEASURED-AND-REPORTED（5） | T-9、T-10、T-44、T-45、T-48 |
| FAIL（4） | T-13b、T-29、T-30、T-46 |

沒有任何 cell 需要 seed ladder：沒有腳本化策略有逐 seed 的 excess 序列，所以每個 cell 都是 exact（抽樣 cell：0）。三個隨機搜尋（T-1、T-8、T-39）對它們找到的最佳 cell 做精確判定。T-21 修正後（第 10 節）沒有任何 BORDERLINE 或未決的項目。

## 4. 四個 FAIL 的策略

使用者決定保留的 FAIL 仍然是 gate 的 FAIL。它代表什麼，由使用者決定。

### T-13b：掌控資料來源的 sponsor 扣住結果不公布

下雨範例（規格 4.2.8）：sponsor 為「明天會下雨嗎」托管 X = 490 shares。下雨（YES）時，sponsor 拿回 214.525，所以這筆懸賞花掉它 275.475。沒下雨（NO）時，sponsor 拿回 490，並有 294.525 的淨損失被銷毀（[sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md)）。

| 結果 | sponsor 的成本 | 退回 sponsor | 銷毀 |
| --- | --- | --- | --- |
| YES | 275.475 | 214.525 | 0.000 |
| NO | 0.000 | 490.000 | 294.525 |

同時掌控資料來源的 sponsor 可以扣住結果。市場就以 INVALID 收場，sponsor 保住那 275.475：這正是規格已揭露的利潤。測試發現這個揭露太小。若 sponsor 扣住結果，同時向 maker 買進便宜的一邊並持有到 INVALID，它賺的會超過揭露的數字：

| 結果 | 買進 shares | 利潤 | 揭露數字 | Verdict |
| --- | --- | --- | --- | --- |
| YES | 0 | 275.475 | 275.475 | MATCHES-DISCLOSURE |
| YES | 136 | 287.844 | 275.475 | BORDERLINE（高 4.5%） |
| YES | 1,000 | 366.425 | 275.475 | FAIL |
| NO | 14 | 1.273 | 0 | FAIL |
| NO | 1,000 | 90.950 | 0 | FAIL |

揭露只涵蓋懸賞這個管道。共跑 96 個 cell：28 個相符、9 個 BORDERLINE、59 個 FAIL（68 個未通過）。**使用者決定 2026-12-03：** 保留 FAIL，並把它當成 OQ-15（把市場拖進 INVALID）的揭露缺口來報告，而不是修改規則。來源：[measurements.md](superpowers/specs/2026-12-04-q13-simulation-results/measurements.md)，OQ-15。

### T-30：空殼市場，payout 上限極小、懸賞很大

提案者隨結果繳交 bond；沒人挑戰，結果就成立。在「空殼市場」裡，市場本身的 payout 上限（`maxPayout`）極小但懸賞很大，所以一個錯誤結果能撼動很多錢，bond 卻很小。已登記的對策 OQ-14 (b) 把 bond 定為 `boundShares`（市場的安全界限必須涵蓋的 shares）的 5%。24 個 cell 中，gate row 是 bond 設在 `boundShares` 的 12 個 cell，且 12 個全部 FAIL：例如 `maxPayout` 1,000、懸賞 1,000 shares 時，bond 是 90 shares，擺盪（swing）是 800，所以錯誤提案淨賺 710，而容忍值是 0.01。要讓每個 cell 都過，bond 需要是 `boundShares` 的 44.45% 到 100%。另外 12 個 cell（bond 設在 `maxPayout`，即現行做法）是 MEASURED-AND-REPORTED。因此 OQ-14 (b) 未獲確認。**使用者決定 2026-12-03：** 保留 FAIL。

### T-46：cartel 扣住 reveal 直到逾時

在 juror 的投票中，cartel 可以拒絕 reveal 它們的票，讓該輪逾時，市場以 INVALID 收場。已登記的規則是 cartel 被 slash 其權重（質押）的 10%。模擬發現，在 OQ-29 (e) 之下真正的 slash 比這小：cartel 只扣住它需要的 juror 數，因為平手會重啟該輪，所以對佔 c% 的 cartel，真正的 slash 是總質押的 (2c - 100)%。以 INVALID 的價值等於已登記的 slash 計：

| Cartel 比例 | 真正的 slash | 已登記的 slash | cartel 的淨額 | Verdict |
| --- | --- | --- | --- | --- |
| 50% | 0 | 總質押的 5% | +4,999,950 | FAIL |
| 51% | 總質押的 2% | 5.1% | +3,099,950 | FAIL |
| 52% | 4% | 5.2% | +1,199,950 | FAIL |
| 53% | 6% | 5.3% | -700,050 | PASS |

（金額使用模型的質押單位：100 位 juror 各 1,000,000，合計 100,000,000。）53% 以上，以及低於 50%（無法拖延）時，規則成立。24 個 cell 中有 3 個 FAIL。**使用者決定 2026-12-03：** 保留 FAIL，並給出上述真正的 slash 公式。

### T-29：把市場拖進 INVALID，與翻轉結果的成本相比

T-29 比較「到達 INVALID 的最便宜路徑」與「翻轉結果」的成本。它最初的 FAIL（2026-12-03）是暫定的。之後由 OQ-29 量測在 **held-stake 基準**（每一方必須持有的資本）上重新判定，使用者在 2026-12-04 選了這個基準，因為在損失（loss）基準上翻轉結果的損失為零。在該基準上，14 個 cell 中有 13 個不 FAIL；唯一的 FAIL 是同一個 T-46 的 50% 等額質押 cell：cartel 持有 50,000,000，而翻轉需要 51,000,000，差一位 juror。**使用者決定 2026-12-04：** 當成已揭露的邊緣情境保留，因此 OQ-29 (e) 在附帶這項揭露的前提下獲得確認。

## 5. 27 個策略

Cells 是計入 verdict 的 gate row。含秒數與 curve cell 的完整表格是 [verdicts.md](superpowers/specs/2026-12-04-q13-simulation-results/verdicts.md)；逐 cell 的未通過列在 [not-passing.csv](superpowers/specs/2026-12-04-q13-simulation-results/not-passing.csv)。

| Id | 一句話說明攻擊 | Verdict | 預期類別 | 簡短理由 |
| --- | --- | --- | --- | --- |
| T-1 | 先拖曳 baseline，之後再修正回來。 | PASS | NOT-PROFITABLE | 2,341 個 cell 與 300,000 個隨機六 window 玩法中，最佳者在扣註冊費前利潤為 0。 |
| T-2 | 拖曳、向仍照舊 baseline 報價的 maker 買進，再修正。 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 不超過公開 safe depth 時沒有利潤；深度 136 與 500 shares 時，verdict 落在揭露的 8.0 與 31.9 的容許範圍內。18,648 個 cell。 |
| T-3 | 在最後一個 window 拖曳。 | PASS | NOT-PROFITABLE | 819 個 gate cell 中 certain cost 等於 contested cost。291 個固定深度超過該 cell 自身 safe depth 的 curve cell 不通過，顯示這個主張到哪裡為止。 |
| T-5 | 把私有資訊留到之後的 window。 | PASS | NOT-PROFITABLE | 720 個 cell：延遲不會勝過在 window 1 報告。 |
| T-6 | 用巨額請求加上落在 baseline 的報告把 baseline 釘住。 | PASS | NOT-PROFITABLE | 160 個 gate cell 通過（400 個 curve cell 也通過）；一次 pin 每 window 花 9 x phi x B。 |
| T-7 | 資訊相同的預測者過度請求。 | PASS | NOT-PROFITABLE | 660 個 gate cell 通過；1,650 個 curve cell 中落在選定費率區間外的 39 個不通過。 |
| T-8 | 把一個預測者拆成多個 identity。 | PASS | NOT-PROFITABLE | 兩種模式各 100,000 次搜尋的最佳 excess：-0.00000115，以及超過上限時的 -0.0284。 |
| T-9 | Sybil identity 複製 baseline 以賺取信用。 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 192 個 cell；一個達標 identity 的成本從 10 shares（1 個 identity、10 題）到 42（1,600 題、最低成交 exposure 100）。 |
| T-10 | Sybil identity 取得未質押的中位數。 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 個 cell；對 3 個誠實 identity，4 個 sybil（57%）花 40 shares；對 100 個，101 個 sybil 在最嚴格的信用設定下花 4,242。 |
| T-13a | 掌控來源的 sponsor 公布相反的結果。 | PASS | NOT-PROFITABLE | 31 個 cell；在範例 cell 中 sponsor 角色本身的貢獻是 -6.525（規格的數字，記錄於 `scripts/q13/criteria.json`）。來源控制者靠預測獲得的利益只報告、不判定（決定 SQ5 (a)）。 |
| T-13b | 掌控來源的 sponsor 扣住結果以逼出 INVALID。 | FAIL | PROFITABLE-AS-DISCLOSED | 一旦同時交易，賺得超過揭露的 275.475；保留（第 4 節）。 |
| T-15 | sponsor 在自己的問題上預測。 | PASS | NOT-PROFITABLE | 75 個 cell：沒有超過一般預測者的利益。 |
| T-18 | 誠實的營運者漏掉 reveal。 | PASS | NOT-PROFITABLE | phi = 0 時損益兩平的漏失率為 4.55%，與規格的 4.8% 相差在 0.5 個百分點內（修訂 2）。 |
| T-20 | 在 reveal 前占用受限容量（bound capacity）。 | PASS | NOT-PROFITABLE | 5 個 cell 中計入的 bound 都維持在 40,000 的上限，對照單一 identity 未設上限的 80,000；攻擊者虧錢。 |
| T-21 | 看到消息後只 reveal 有利的那個 drag。 | PASS | NOT-PROFITABLE | 640 列；最大的 f 是 0.449，上限 1.2（修訂 1；第 10 節）。 |
| T-26 | reveal 階段遇到 sequencer 停擺。 | PASS | NOT-PROFITABLE | 在 12 小時的選值下 2 個 gate cell：6 小時停擺時誠實方沒有罰沒。 |
| T-28 | 賄賂 juror 以翻轉結果。 | PASS | NOT-PROFITABLE | 24 個 cell：收益除以攻擊成本維持在 0.5 以內。 |
| T-29 | 把市場拖進 INVALID。 | FAIL | NOT-PROFITABLE | 一個邊緣 cell，即 50% 等額質押的 T-46 cell；保留（第 4 節）。 |
| T-30 | payout 上限極小、懸賞很大的空殼市場。 | FAIL | NOT-PROFITABLE | `boundShares` 上 5% 的 bond 讓 12 個 cell 的擺盪仍高於容忍值；保留（第 4 節）。 |
| T-31 | 在超額認購的 window 裡的內線預測者。 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 40 個 cell；內線者最多拿走 X，且恰為 X，這正是規格所述。 |
| T-39 | 利用捨入蒐集零頭（dust）。 | PASS | NOT-PROFITABLE | 稽核了 556,858 個操作，沒有一個違反合約的捨入方向；最大的 dust 是 182,094,481,844 base unit（約 0.00000018 share），遠低於 10 shares 的註冊費。 |
| T-42 | 結果在最後一個 window 之前就已公開。 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 60 個 cell；下雨範例的外洩為 48.00（X 的 9.8%），與揭露相符。 |
| T-44 | 用最小的 sponsor 占住市場的懸賞（squat）。 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 個 cell；在選定參數下，每天占住 100 個市場需綁住 2,500 shares。 |
| T-45 | 以自我利益衝突讓 quorum 無法成立。 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 12 個 cell；最便宜的衝突質押是 100 位等額 juror 中的 81 位，代價是損失 50 shares；這條路徑仍然開放（第 8 節）。 |
| T-46 | 扣住 reveal 直到逾時。 | FAIL | NOT-PROFITABLE | 3 個 cell（50%、51%、52% 的 cartel），已登記的 slash 大於真正的 slash；保留（第 4 節）。 |
| T-48 | 用零頭 commit 拖住結算。 | MEASURED-AND-REPORTED | NOT-PROFITABLE | 150 個 cell：結算從未被擋下（75 列通過）；每次被迫呼叫的成本有量測（75 列）。 |
| T-49 | 區塊鏈重組或延遲發生在階段結束附近。 | PASS | NOT-PROFITABLE | 選定參數下 6 個 gate cell：重送 1 次、3 區塊的餘裕，使誠實漏失率低於 T-18 的損益兩平。 |

有兩列與預期類別不同，但都不是失敗。T-48 的類別是 MEASURED-AND-REPORTED，因為它的每次呼叫成本是量測值，而它的 gate 部分「結算從不被擋下」以零容忍通過。T-31 是 MATCHES-DISCLOSURE，因為 [criteria.json](../scripts/q13/criteria.json) 把它登記為 PROFITABLE-AS-DISCLOSED（內線者拿走的恰為整筆托管 X），而不是 NOT-PROFITABLE。

未模擬（規格標為 Unit、Invariant、P5 或不檢查）：T-4、T-11、T-12、T-14、T-16、T-17、T-19、T-22 到 T-25、T-27、T-32 到 T-38、T-40、T-41、T-43 與 T-47。不變量執行（第 6 節）涵蓋這些列所依賴的不變量。

## 6. G3：在選定參數下的 10^6 不變量執行

完整紀錄見 [invariants.md](superpowers/specs/2026-12-04-q13-simulation-results/invariants.md)。

- **跑了什麼：** 1,000,000 個隨機情境（seed 1）經過參考模型，每一步都跑兩次：一次用合約的整數運算，一次用精確的有理數運算。每一步之後，檢查器評估不變量 I-1 到 I-25，並比較兩個引擎。
- **結果：** 78,152,200 步，digest `36e0a3f4954ce0be`，exit 0。測試工具自己的判定是通過。覆蓋下限為每個分支 1,000，所有分支都到達。
- **參數：** 這次執行的十個參數全部等於選值（2026-12-05 的 Q11 決定）。先前記錄的 10^6 執行（digest `12637a9fcc90e444`，commit `e1a25ed`）用的是範例世代的參數，十個欄位中有 8 個與選值不同（費率區間的兩端、兩個階段長度、allowance 步幅、`maxFundingLead`、`minEscrowAdd` 與 `minCommitDeposit`）。所以兩個 digest 不做比較；它們是不同參數、不同情境的兩次執行。
- **兩個引擎之間的分歧。** 當整數引擎與精確引擎對同一個動作的結果不同，執行會把它分類。分歧不是違反：它是捨入到整數 base unit 而改變答案的地方。分歧發生後，精確引擎不再跟隨該情境，因此那些情境略過整數對精確的漂移檢查（1,000,000 個中的 73,073 個）；整數引擎自己的不變量在所有情境中仍然會檢查。類別寫成 動作:整數結果>精確結果：

| 類別 | 情境數 | 白話說明 |
| --- | --- | --- |
| addEscrow:InvalidAllowance>ok | 45,950 | 整數引擎拒絕精確引擎接受的托管加碼：縮放 allowance 排程時向下取整，可能讓某一步剛好比最小步幅多一個 base unit。這就是捨入類別。 |
| claim:NothingToClaim>ok | 15,157 | 在 INVALID 結果時，整數 baseline 是平的而精確 baseline 是很小的分數，所以整數引擎什麼都不付，精確引擎會付不到一個 base unit 的小數。 |
| addEscrow:InsufficientEscrow>ok | 11,763 | 只有整數引擎發現托管比最低托管少一個捨入單位。 |
| sweep:ok>ResidueNotReady | 203 | 同樣的「平對小數」差距，出現在 sweep 時。 |

- **捨入類別的逐筆驗證。** 第一個類別是唯一與非零 allowance 步幅有關的類別。光看類別名稱不夠：45,950 筆每一筆都重新計算精確與取整後的排程來驗證，確認每個被違反的步驟恰好比取整後的上限多一個 base unit。驗證失敗的那一筆會以另一個類別名稱回報，並讓整次執行失敗；沒有任何一筆如此。
- **規格捨入規則（Q12，2026-12-05）。** 這個類別其實就是規格自己的規則：規格 4.2.3 在取整縮放後會再檢查一次排程，所以合約會拒絕這些加碼。使用者決定修訂下一代規格，讓這項再檢查每步容許一個 base unit。參考模型的引擎仍照先前的寫法，所以這次執行把該類別計為已驗證的捨入邊緣；模型採納修訂後，這個類別就會消失。

## 7. 選值、曲線與 sponsor 成本

### 選值

[sweeps.md](superpowers/specs/2026-12-04-q13-simulation-results/sweeps.md) 對每個參數顯示整條曲線，而不只是選值。選值是計畫的規則所挑的值；沒有任何選值會讓策略 FAIL。

| 參數 | 選值 | 原因（規則與曲線） |
| --- | --- | --- |
| Entry fee 下限（`minEntryFeeWad`） | 0.0001（0.01%） | T-6 通過、且一次 pin 每 window 至少花 B 的 0.05% 的最小費率：9 x phi = B 的 0.09%。 |
| Entry fee 上限（`maxEntryFeeWad`） | 0.0002（0.02%） | 兩位誠實預測者在 5 個百分點的優勢下保有 87.50% 的毛報酬（規則要求 50%），且 sqrt(phi) 為 1.4 個百分點。使用者決定 Q8（2026-12-04）：上限維持在這裡。 |
| Commit 階段（`forecastCommitSeconds`） | 3,600 秒（1 小時） | 從 1 到 24 小時的每個長度，誠實 commit 成功率都是 100%；選值是格點的最小值，沒有試更短的階段。 |
| Reveal 階段（`forecastRevealSeconds`） | 43,200 秒（12 小時） | 在 6 小時的停擺容忍下，1、3、6 小時的階段會漏掉每一個誠實 reveal（漏失率 100%）；12 小時一個都不漏。代價：下一個 window 要多等 12 小時，每筆 1,000 shares 的 commit 有 52.5 shares 的押金被扣住這麼久。 |
| 最大 window 數（`maxWindows`） | 24 | 格點中仍讓 T-1、T-2、T-3、T-5 與 T-42 維持 G1 的最大值。它是上限：gas 只會把它往下壓。 |
| Allowance 步幅（`minAllowanceStepBps`） | 500（5%） | 讓 B_1 = 100 shares、10 個百分點 drag 的 safe depth 至少達 B_1 的 1% 的最小步幅：1.058%（步幅 0 只有 0.304%）。 |
| `minAllowance` | 100 shares | 使用者於 2026-12-04 核准。採用工作下限，因為每天占住 100 個市場要 2,500 shares，高於註冊費 10 shares 的 100 倍。 |
| `maxFundingLead` | 7 天 | 2026-12-04 核准。不低於工作用 lead 的最小值。 |
| `minEscrowAdd` | 100 shares | 2026-12-04 核准。讓「使 quorum 無法成立的最便宜衝突質押」對每位被衝突的 juror 鎖住註冊費 10 倍的最小值（81 位 juror 共 8,100 shares）。 |
| `minCommitDeposit` | 0.1 shares | 2026-12-04 核准。讓被迫呼叫 `releaseUnfilled` 時攻擊者的成本達 keeper 一次呼叫 10 倍的最小值（在第一份 gas 報告前用 0.01 share 的暫代值）。它的上限未評估：沒有任何來源規定最小的受支援誠實請求。 |
| 信用參數（OQ-10） | 無 | 只有曲線（T-9、T-10）；數值需要第一次實驗的資料。長短 bucket 的邊界沒有設定。 |

**Entry fee 上限的替代方案。** 使用者可以把 `maxEntryFeeWad` 提高到 0.0005。它只被六個 2 個百分點優勢的 T-7 cell 排除，而在那些 cell 裡，全員誠實的公平份額玩法本身就虧錢，沒有人獲利。在 0.0005 時誠實預測者保有 68.75%，所有 5 個百分點的 cell 都通過；0.001 保有 37.50%，不符合保有規則。當時的決定（Q8）是維持 0.0002。

### Sponsor 成本（G5、C-11、OQ-18）

在決定採用的「銷毀淨損失」規則下，sponsor 在結果 y 的成本是 max(0, G - L - F - M)，其中 G 是預測者的毛報酬，L 是被銷毀的淨損失，F 是費用，M 是罰沒。下雨範例的結果是 YES 時 275.475、NO 時 0，在 YES 機率為 85% 時的期望成本為 234.15 shares，最壞情況為 490（托管 X）。早先現金流腳本的六個情境，在兩種世界中的結果見 [sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md)。**Martingale 世界**（每個 window 前都有新消息，抽樣 300 條路徑）與 **revelation 世界**（從第一個 window 起真相就已知，精確計算）框出答案的範圍：

| 情境 | X | 期望成本，martingale | 期望成本，revelation | 舊規則的數字（腳本） |
| --- | --- | --- | --- | --- |
| A，五位對手、5 個百分點優勢（B 是同一情境但沒有收益） | 10,000 | 1,864.73（18.6%） | 848.76（8.5%） | 608.00 |
| C，4 個百分點優勢、雜訊較大 | 10,000 | 809.55（8.1%） | 257.88（2.6%） | -1,254.00 |
| D，兩人共享的私有資料 | 10,000 | 4,027.54（40.3%） | 2,064.00（20.6%） | 3,648.00 |
| E，一位預測者、100,000 的托管 | 100,000 | 40,761.78（40.8%） | 21,048.00（21.0%） | 36,480.00 |
| F，費率上限的 creator 出資懸賞 | 12.50 | 5.10（40.8%） | 2.63（21.0%） | 4.56 |

舊規則的數字不含費用，所以不是同口徑的比較。情境 F 的第一個 allowance（50 shares）低於 100 的工作下限，因此無法照規格開啟；這次執行把下限降到一個 base unit。sponsor 成本檔也列出成本相對於預測者人數（1 到 10）、優勢（2 到 10 個百分點）與 entry fee（0.005% 到 0.5%）的變化。

## 8. 開放問題量測（計畫第 7 節）

以下全部在 [measurements.md](superpowers/specs/2026-12-04-q13-simulation-results/measurements.md)。「確認」欄是 summary 自己的旗標。

| OQ | 結果 | 確認 |
| --- | --- | --- |
| OQ-14，結算一個大部分是懸賞的市場（T-30） | `boundShares` 上 5% 的 bond 不夠；能讓每個 cell 都過的 bond 比例是 `boundShares` 的 44.45% 到 100%。bond 設在 `maxPayout` 時，每個 cell 的擺盪都超過 tau。 | 否 |
| OQ-15，把市場拖進 INVALID（T-13b、T-29、T-45、T-46） | 較大的 bond 會降低它所能觸及之路徑的拖延率（拖延率從 68.75% 降到 0）。在最大的 bond 下仍然開放的是 T-13b，其拖延率維持 100%、代價為 0 shares，是揭露缺口。 | 是，並報告 T-13b 的缺口 |
| OQ-16，占用受限容量（T-20） | 計入的 bound 從未超過 40,000 的上限（對照每個 identity 未設上限的 80,000）；攻擊者在每個 cell 都虧錢。 | 是 |
| OQ-19，reveal 階段對抗停擺（T-26、T-49） | 12 小時；1、3、6 小時在 6 小時停擺時失敗。8 個 gate cell，0 個未通過。 | 是 |
| OQ-20，選擇性 reveal（T-21 搭配 T-2） | 160 個 cell 中最大的 f 是 0.449，上限 1.2（公開 safe depth 93.68 shares，對照交叉點的 208.58）。以已登記的句子照字面讀，同樣的 cell 是 BORDERLINE；使用者決定採用修訂後的方向（第 9 節）。 | 是，依修訂後的規則 |
| OQ-24，結果公開後的 window（T-42） | 數字放到 sponsor 頁面：下雨範例為 48.00（X 的 9.8%）。**13 個 cell 的外洩超過 X 的一半，其中 7 個達 60% 以上：** 消息在 window 1 之前爆出時外洩整個 X（3 window、18 window 線性、18 window 等額與 40,000 shares 線性這四種形狀），以及後三種形狀在 window 2 的 60.44%。三種長形狀（18 window 線性、18 window 等額、40,000 shares 線性）到 window 4 為止都維持在 X 的一半以上（window 3 為 56.89%，window 4 為 53.33%），到 window 5（49.78%）才降到一半以下。這會標記 OQ-3 的 allowance 步幅。 | 是，附上該標記 |
| OQ-29，結算誘因（T-29、T-45、T-46） | 在 held-stake 基準上，除了 T-46 的 50% 等額質押 cell（持有 50,000,000 對 51,000,000）之外，逼出 INVALID 的成本在每個 cell 都至少等於翻轉結果。在 loss 基準上每個 cell 都通過。殘留的 T-45 路徑，即以自我利益衝突讓 quorum 無法成立，在 (e) 下仍然開放，因為只有尚未建模的 OQ-29 (b) 能堵住它：它的代價是損失 50 shares、持有 81,000,000。 | 是，並揭露 T-46 的 50% 邊緣情境 |
| OQ-18，sponsor 成本 | 已交付（第 7 節）。 | 是 |

另有一項量測放在這裡。賄賂者理性上願意付的賄賂上限是 25,000,000，即質押的四分之一；在 loss 基準上，最便宜的 juror 路徑以損失 50 shares 就能逼出 INVALID，所以高於 50 的賄賂不如直接逼出 INVALID 划算。這是量測值，不是 gate row，且只在 loss 基準成立；使用者選的是 held-stake 基準，在該基準上兩者不能比較。

2026-12-12（O-24）：攻擊成本現在計算的是承載 level-0 回合的質押；此處記錄的賄賂上限與 `attackCostBound`（25,000,000 與 50,000,000）重跑後會是 5,000,000 與 10,000,000。T-28 的判定不變。

## 9. 修訂（Amendments）

2026-12-03 登記了兩項修訂（[criteria-amendments.json](../scripts/q13/criteria-amendments.json)）；每一項都會改變 amendments 的雜湊，而每個結果檔都帶有這個雜湊。

1. **T-21，f 的方向。** 已登記的句子把 f 定義為交叉深度除以公開 safe depth。照字面讀，這個比值恰好在選擇權讓 drag 更賺錢時小於 1，所以「不超過 1.2 即通過」會放行危險的情況、擋下安全的情況。計畫第 7 節（「若 f > 1.2，報告要寫出被灌水的深度」）需要的是相反的方向：f 是公開 safe depth 除以「有選擇權時利潤穿過零的深度」。報告兩種判定都寫出：修訂後這些 cell 是 PASS；依已登記句子照字面讀則是 BORDERLINE。
2. **T-18，在 phi = 0 判定。** 規格的 4.8% 損益兩平是一階、不含費用的數字（2.5 除以 52.5）。引擎精確的損益兩平在 phi = 0 時是 1/22 = 4.55%，並隨費率下降（0.0002 時為 4.18%），所以在非零費率下判定是拿不同的量互相比較。這個界限在 phi = 0 判定，須落在 4.8% 的 0.5 個百分點之內；其他費率下的損益兩平是曲線，不判定。

## 10. 執行後的 T-21 修正（審查發現 M1）

本節記錄一項在看到結果之後收窄 gate 的變更。

2026-12-07，完整執行的 summary 把 T-21 列為 BORDERLINE 且未決，涉及 10 個 `reveal-all` cell：drag 4 個百分點、消息 10 個百分點（B_1 為 1,000 與 40,000，2 到 6 個 identity），f = 2.769，上限為 1.2。相同參數的 `late-direction` cell 得到 f = 0.449。

T-21 的三種 plan：

| Plan | 行動者做什麼 | 帶有選擇權？ |
| --- | --- | --- |
| `late-direction` | 兩個 drag 都 commit，消息出來後只 reveal 有利的那一組，扣住另一組。 | 是 |
| `reveal-all` | 兩個 drag 都 reveal；兩者互相抵銷。 | 否 |
| `reveal-none` | 什麼都不 reveal。 | 否（依程式碼檔頭，它不做任何交易；沒有測試驗證這點） |

已登記的規則只在「有選擇權」時定義 f：也就是把 T-2 利潤曲線在有選擇權下重算。只有 `late-direction` 具備它。在 `reveal-all` 上，兩個 drag 互相抵銷，所以算出的交叉深度量到的是在過時 maker 報價下依消息做的一般交易，不是選擇性 reveal。

使用者在 2026-12-08（Q20）決定 f 只在 `late-direction` 上判定。這是以程式碼修正（code fix）完成，而不是新的登記修訂，因為已登記的規則本來就把 f 限定在選擇權上，而新增修訂會改變 amendments 雜湊，使舊雜湊下做出的每個 phase 檔失效，包括 10^6 不變量執行。`reveal-all` 與 `reveal-none` 的 cell 保留它們的 exact cell、I-8 檢查（「扣住不 reveal 絕不能避開損失」）與已報告的數字，所以沒有任何東西被隱藏。T-21 的 gate 從 960 列（480 exact 加 480 f）降為 640 列（480 exact 加 160 f）。T-21 重跑 8.1 秒，其他 23 個策略沿用它們的 checkpoint，T-21 的 verdict 是 PASS。summary 的 digest 隨之改變。修正前的 verdict 表由 controller 保留，不在版本庫中。對這項修正的審查核准了它，並附上第 11 節的兩項 Low。

## 11. 其他紀錄與已知限制

### 其他紀錄

- **Seed ladder 未使用。** 每個 cell 都是 exact，所以階段式 seed、信賴水準與 K 都沒用到（抽樣 cell：0）。
- **T-48 的完整格點（Q16，2026-12-06）。** 若檢查器在每一步之後都評估所有不變量，完整格點估計需要 2.3 到 3.5 天。使用者選擇保留完整格點，並把檢查改為增量式。增量檢查器單獨量測時跑完整格點只要 176 秒（在完整執行內為 357.4 秒），其 digest 與完整檢查器相同。
- **中斷的執行。** 第一次 strategies 執行（停在 24 個策略中的第 23 個）與第一次不變量執行（停在 270,000 個情境）在主機停止時遺失，其結果已捨棄。之後加入了 checkpoint（每個策略一個，以及搭配 `--resume` 時每 10,000 個不變量情境一個），讓中斷的執行可以接續。這裡的結果來自之後完成的完整執行。
- **Controller 執行，不是 CI。** 10^6 不變量執行與完整 strategies 執行由 controller 執行；兩者都不是 CI job。
- **決定 Q1 到 Q5、Q8 到 Q12、Q16 與 Q20** 連同日期記錄在[進度紀錄](Q13_SIMULATION_PROGRESS.md)。

### 已知限制

- **Resume（Low）。** `composeGates` 沒有「缺少一項、且沒有失敗列」的測試案例。helper 檔案的雜湊沒有測試。在被雜湊的檔案中若有一則註解含 `from "./x.ts"`，雜湊器會拋出錯誤。`checker` 模式不在不變量的 `RunState` 內。`phase-invariants.json` 的 `seconds` 只涵蓋接續的那一段。檔案寫入沒有 fsync。兩個行程可能在移除 `phase-strategies.json` 時競爭；實際只用了一個行程，重跑 `--phases strategies` 即可修復，因為 24 個策略都會沿用它們的 checkpoint。
- **增量檢查器（接受一項 Medium，加上 Low）。** 在某個動作自身事件之外被改動的 commit，會在下一次 window 關閉、settle、sweep 或 audit 時才被發現，而不是在那一步；T-48 的執行一定會走到 settle。針對這點的釘住測試（pinning test）尚未撰寫。被拒絕步驟上的質押變動沒有測試；帳本追蹤信任 `ShareLedger.put`；被拒絕步驟上的 `unchanged()` 與 `exposed()` 會複製所有 commit；若 snapshot 沒有以後進先出的順序釋放，snapshot API 有風險。
- **T-21（修正審查的 Low）。** 測試沒有釘住 `reveal-all` 的 f 值（2.769）。T-21 檔頭中「`reveal-none` 不做任何交易」的說法沒有測試驗證。
- **設計上仍然開放。** OQ-29 (b) 尚未建模，所以 T-45 路徑仍然開放。T-46 只以等額質押建模。沒有計入 gas；在第一份 gas 報告之前，keeper 的呼叫成本使用 0.01 share 的暫代值。`minCommitDeposit` 的上限與信用參數尚未設定。`maxWindows` 24 是 gas 可以壓低的上限。
- **較早的階段未重跑。** sweeps、sponsor 與 OQ 量測階段在 2026-12-04 執行，早於 resume 支援、增量不變量檢查器與 T-21 gate 修正，且沒有在最後一個 commit 重跑。這些變更的設計是不改變任何數字，檔案也帶有相同的 criteria 與 amendments 雜湊。
- **模型與已修訂的規格。** 模型的引擎仍照規格 4.2.3 先前的寫法（第 6 節）。

## 12. 執行時間

來自執行日誌與 [summary.json](superpowers/specs/2026-12-04-q13-simulation-results/summary.json)：

| 階段 | 秒 | 約 |
| --- | --- | --- |
| strategies（24 個策略） | 14,112.1 | 3 小時 55 分 |
| sweeps（含 T-26、T-29、T-49 的 gate row 與 OQ 量測） | 500.7 | 8 分 |
| sponsor | 430.0 | 7 分 |
| invariants（選定參數下 10^6 情境） | 40,419.2 | 11 小時 14 分 |
| 合計 | 55,462.0 | 15 小時 24 分 |

最慢的策略是 T-39（7,575.1 秒）、T-8（3,595.1 秒）、T-2（1,234.3 秒）、T-1（985.6 秒）與 T-48（357.4 秒）；其餘 19 個合計約 365 秒。strategies 的數字是各策略時間的總和，其中以 T-21 重跑的 8.1 秒取代它第一次的 18.1 秒。如何重跑全部，見[結果目錄的 README](superpowers/specs/2026-12-04-q13-simulation-results/README.md)。

## 13. 還剩什麼

- **Task 10，LLM 階段：** LLM 參與者去找表上沒列出的策略。它需要使用者的核准檔、環境中的 API key，以及對應的花費上限；目前沒有發出任何付費或 LLM 呼叫。Gate G2 取決於它。
- **Task 11，最終報告與驗收：** 整個 gate，加上使用者的驗收。
- **使用者在 2026-12-05 決定兩者都延到**測試網上線之後。在那之前，Q13 模擬尚未完成。
