# P0-2 검토 결과

## 수정본 재검사

기존 재현 시나리오 4개가 통과했다. 별도 재현 테스트에서 남은 문제 3건을 확인했다.

| 최초 재현 | 수정본 결과 |
| --- | --- |
| 빵을 던진 뒤 수령자가 흙을 주움 | `DELIVERY_UNCONFIRMED`를 반환했다. [inventory.test.ts:122](../src/skills/inventory.test.ts#L122) |
| 첫 번째 묶음을 던지는 중 `user_stop` | `toss()` 호출이 한 번이었다. [inventory.test.ts:217](../src/skills/inventory.test.ts#L217) |
| 구리 광석 1블록에서 원석 4개를 얻음 | 피드백이 남은 블록을 2개로 표시했다. [brain.test.ts:1251](../src/cognitive/conscious/brain.test.ts#L1251) |
| 원목 채집 부분 완료 뒤 별도 이동 요청 처리 | `goToCoordinate`가 완료됐다. [brain.test.ts:1283](../src/cognitive/conscious/brain.test.ts#L1283) |

### P2. 다른 플레이어가 새로 던진 같은 아이템도 수령으로 집계함

봇이 빵을 던진 뒤 다른 플레이어가 빵을 던졌다. 수령자가 다른 플레이어의 빵만 줍는 이벤트를 발생시키자 `giveToPlayer()`가 성공했다. 처리기는 기존 드롭 ID만 제외하고 새 드롭은 아이템 종류로 일치 여부를 판단한다. [inventory.ts:421](../src/skills/inventory.ts#L421) · [inventory.ts:435](../src/skills/inventory.ts#L435)

이번 전달에서 봇이 던진 드롭의 수령만 집계한다. 다른 사람이 새로 던진 빵만 주우면 `received: 0`과 `DELIVERY_UNCONFIRMED`를 반환해야 한다.

### P2. 투척 수량에 요청 수량을 기록함

빵 1개를 가진 봇에 2개 전달을 요청했다. `toss()`는 빵 1개를 던졌고 수령 확인은 시간 초과됐다. 실패 결과에는 `tossed: 2`가 기록됐다. [inventory.ts:152](../src/skills/inventory.ts#L152) · [inventory.ts:503](../src/skills/inventory.ts#L503)

완료한 투척 수량을 전달 결과에 사용한다. 위 상황에서 `tossed`는 1이어야 한다.

### P2. 별도 요청의 아이템 전달까지 취소함

원목 채집과 빵 전달을 서로 다른 대화 턴에서 등록했다. 원목 채집이 `partial`로 끝나자 빵 전달도 `cancelled`로 기록됐다. 큐는 `collectBlocks`와 `givePlayer`를 도구 이름만으로 연결한다. [brain.ts:1257](../src/cognitive/conscious/brain.ts#L1257) · [brain.ts:1508](../src/cognitive/conscious/brain.ts#L1508)

선행 작업의 산출물이 필요한 요청에만 의존성을 적용한다. 위 상황에서 빵 전달은 큐에 남아 실행되어야 한다.

### 재검사 결과

| 검사 | 결과 |
| --- | --- |
| `tsc --noEmit` | 통과 |
| `vitest run --pool=threads --maxWorkers=3` | 샌드박스 밖에서 37개 파일, 381개 테스트 통과 |
| `vitest run --pool=threads inventory-p0-recheck.test.ts brain-p0-recheck.test.ts -t 'P0-2 recheck'` | 임시 테스트 3개 실패로 남은 문제 3건 확인 |
| 변경 TypeScript 파일 대상 `eslint` | `blocks.ts`의 `ts/no-explicit-any` 오류 13개, 경고 27개 |
| `git diff --check` | 통과 |

## 최초 검사 기록

[개선안](improvement-plan.md)의 P0-2 수정본에서 아이템 전달, 채집 결과, 작업 큐를 검토했다. 로컬 Vitest에서 아래 네 가지 문제를 재현했다.

### P1. 다른 아이템을 주워도 전달 성공으로 처리함

봇이 빵을 던진 뒤 수령자가 다른 드롭을 줍는 `playerCollect` 이벤트를 발생시켰다. 이벤트 처리기가 수령자 이름만 확인해 `giveToPlayer()`가 성공으로 끝났다. [inventory.ts:266](../src/skills/inventory.ts#L266)

수령 이벤트를 이번에 던진 드롭과 연결한다. 수령자가 다른 드롭만 주우면 제한 시간 뒤 `DELIVERY_UNCONFIRMED`를 반환해야 한다. 요청 수량의 수령을 확인하면 성공으로 기록한다.

### P1. 중지 뒤에도 다음 아이템 묶음을 던짐

아이템 두 묶음을 전달하면서 첫 번째 `toss()` 도중 `user_stop`으로 취소했다. `discard()`는 두 번째 `toss()`까지 호출했다. 전달 함수는 투척 반복이 끝난 뒤 취소를 확인했다. [inventory.ts:41](../src/skills/inventory.ts#L41) · [inventory.ts:227](../src/skills/inventory.ts#L227)

각 투척 전에 취소 신호를 확인한다. 첫 번째 투척 도중 취소하면 결과는 `cancelled`여야 하며, `toss()` 호출은 한 번이어야 한다.

### P1. 남은 블록 수를 획득 아이템 수로 계산함

구리 광석 3블록을 요청한 작업에서 1블록을 캐고 원석 4개를 얻은 부분 완료 결과를 전달했다. 모델에게 보낸 피드백에는 `remaining=0`이 표시됐다. 채집 상태는 `collectedBlocks`로 판정한다. 피드백은 블록 요청량에서 획득 아이템 4개를 뺀 뒤 0을 표시한다. [collection-tracking.ts:178](../src/skills/actions/collection-tracking.ts#L178) · [brain.ts:2577](../src/cognitive/conscious/brain.ts#L2577)

완료로 집계한 블록 수를 채집 결과에 포함한다. 블록 요청은 완료 블록 수로, 아이템 요청은 획득 아이템 수로 남은 양을 계산한다. 위 재현에서 피드백은 남은 블록 2개와 획득한 원석 4개를 표시해야 한다.

### P2. 채집이 부분 완료되면 독립 작업도 취소함

원목 채집 뒤에 별도 대화 턴에서 `goToCoordinate`를 등록했다. 채집 결과가 `partial`이 되자 이동도 `cancelled`로 기록됐다. 부분 완료 처리에서 대기 큐 전체를 비운다. [brain.ts:1237](../src/cognitive/conscious/brain.ts#L1237) · [brain.ts:1455](../src/cognitive/conscious/brain.ts#L1455)

채집 결과에 의존하는 작업만 취소하거나 조건을 다시 평가한다. 별도 이동 요청은 큐에 남아 실행되어야 한다.

### 최초 검증 결과

| 검사 | 결과 |
| --- | --- |
| `tsc --noEmit` | 통과 |
| `vitest run --pool=threads --maxWorkers=3` | 샌드박스 밖에서 재실행해 37개 파일, 375개 테스트 통과 |
| Vitest 임시 재현 테스트 | 4개 실패로 위 문제 4건 확인 |
| 변경 TypeScript 파일 대상 `eslint` | `ts/no-explicit-any` 오류 18개, 경고 27개 |
| `moeru-lint .` | 결과가 나오기 전에 중단 |
| `git diff --check` | 통과 |

실제 Minecraft 서버에서 플레이 검증은 남아 있다.
