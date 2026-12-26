# Spec Delta

## MODIFIED Requirements

### Requirement: Localized OAuth approval page
The Gateway SHALL render the `/oauth/authorize` approval page, including its validation messages, in `zh-CN` or `en`. It MUST use the console language cookie when that cookie holds a supported language, otherwise the request's `Accept-Language`, otherwise `en`. The page's `lang` attribute MUST match. Both languages MUST give the same scope, execution warning and conditional credential prompts. Locale MUST NOT affect fields, security headers or approval behavior.

#### Scenario: Chinese browser approves an app
- **WHEN** a browser sending `Accept-Language: zh-CN,zh;q=0.9` with no language cookie opens an authorization request
- **THEN** the approval page, its labels and its Approve and Deny buttons are in Chinese, and `<html lang="zh-CN">` is set

#### Scenario: Console choice wins
- **WHEN** the owner chose English in the console of a browser that sends `Accept-Language: zh-CN`
- **THEN** the approval page renders in English

#### Scenario: Wrong code in Chinese
- **WHEN** the approval page is in Chinese and the owner submits a wrong authentication code
- **THEN** the page re-renders in Chinese with a Chinese error message and the failure still counts toward rate limiting

#### Scenario: Scope is clear in either language
- **WHEN** the approval form opens or re-renders after a failed attempt in either supported language
- **THEN** it describes read, write and execute on `default` on current and future devices in that language, keeping the workspace name literal
- **AND** it shows no instructions to select resources or enter a workspace
