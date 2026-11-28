{{- define "ux-feedback-pilot.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "ux-feedback-pilot.validatePath" -}}
{{- $segments := splitList "/" .Values.review.page -}}
{{- if or (has "." $segments) (has ".." $segments) (eq (index $segments 1) "__review") -}}
{{- fail "review.page must be an exact pathname outside /__review" -}}
{{- end -}}
{{- end -}}
