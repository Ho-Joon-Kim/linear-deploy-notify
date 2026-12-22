# linear-deploy-notify

배포가 끝나면, 그 커밋으로 머지된 PR에 연결된 Linear 이슈에 배포 결과 댓글을 답니다. Jenkins와 GitHub Actions 둘 다에서 씁니다.

- 이슈 찾기: 머지된 PR의 브랜치 이름, 제목, 본문에 있는 이슈 키(예: ENG-31). staging을 main으로 올리는 릴리즈 PR처럼 다른 PR들을 묶어 올리는 경우, 그 안에 들어간 PR들까지 찾아서 각 이슈에 달아 줍니다.
- 성공: 환경, PR, 커밋, 빌드 기록 링크
- 실패: 위 내용에 더해 실패한 단계, 로그 마지막 100줄(접힘), 전체 로그 파일(Linear에 업로드)
- 알림이 실패해도 빌드 결과는 바뀌지 않습니다

## GitHub Actions

저장소(또는 조직) Secrets에 `LINEAR_API_KEY`를 넣고, 배포 job 뒤에 job 하나를 붙입니다. GitHub 토큰은 기본 `GITHUB_TOKEN`을 쓰므로 따로 만들 필요가 없습니다.

```yaml
  notify-linear:
    needs: deploy
    if: always()
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
      actions: read
    steps:
      - uses: Ho-Joon-Kim/linear-deploy-notify@v1
        with:
          environment: production
          result: ${{ needs.deploy.result }}
          linear-api-key: ${{ secrets.LINEAR_API_KEY }}
          team-keys: ENG
```

실패 로그는 이 실행에서 실패한 job들의 로그를 가져와 붙입니다. 그래서 배포 job 안의 step이 아니라 별도 job으로 붙여야 합니다(진행 중인 job의 로그는 아직 받을 수 없음).

## Jenkins

Jenkins 관리 화면에서 라이브러리나 스크립트 승인을 설정할 필요가 없습니다. 자격증명 두 개만 있으면 됩니다.

1. Jenkins 관리 > Credentials > System > Global credentials에 두 개를 만듭니다. 이미 있으면 그대로 씁니다.
   - ID `linear-api-key`: Linear 개인 API 키 (Secret text)
   - ID `github-token`: 대상 저장소의 PR과 커밋을 읽을 수 있는 GitHub 토큰. Secret text, Username with password, GitHub App 중 어느 종류든 됩니다
2. [`jenkins/notify-linear.groovy`](jenkins/notify-linear.groovy)의 함수 두 개를 Jenkinsfile 맨 아래(pipeline 블록 밖)에 붙여 넣습니다. 알림 스크립트는 그 안에 적힌 커밋으로 고정해서 내려받습니다.
3. post에서 부릅니다.

```groovy
post {
  success { notifyLinear('success', 'staging', 'owner/name', 'ENG') }
  failure { notifyLinear('failure', 'staging', 'owner/name', 'ENG') }
}
```

sh가 도는 곳에 curl과 docker가 있어야 합니다. 실패 로그는 `JENKINS_HOME` 아래 빌드 로그 파일을 읽어서 붙이므로, sh가 컨트롤러에서 돌 때만 붙습니다(다른 에이전트면 로그 없이 댓글만 답니다). Jenkins 자체가 컨테이너 안에서 돈다면 `HOST_WORKSPACE`에 호스트 쪽 작업 경로를 넣어 두세요.

전역 공유 라이브러리로 쓰고 싶다면 이 저장소를 Global Pipeline Libraries에 등록하고 `@Library('linear-notify') _` 뒤에 `notifyLinear(result: 'success', environment: 'staging', repo: 'owner/name', teamKeys: 'ENG')`처럼 불러도 됩니다(`vars/notifyLinear.groovy`).

## 입력값

| 이름 | 설명 |
| --- | --- |
| environment | 댓글에 보일 환경 이름 |
| result | success, failure, cancelled (그 밖의 값이면 아무것도 안 함) |
| team-keys / teamKeys | 찾을 팀 키, 쉼표로 구분. 비우면 워크스페이스의 모든 팀 |
| log-file (Actions) | 실패 때 붙일 로그 파일. 비우면 실패한 job 로그 |

스크립트만 따로 돌릴 때는 `resources/linear-deploy-notify/notify-linear.mjs` 맨 위 주석의 환경 변수를 보세요. `DRY_RUN=1`이면 Linear에 쓰지 않고 댓글 내용만 출력합니다.
