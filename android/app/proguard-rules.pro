# 抓包端默认不混淆（minifyEnabled=false 也不会走这里，留着以防 release 开启）
-keep class com.chaquo.python.** { *; }
-keep class com.stzb.capture.** { *; }
-dontwarn com.chaquo.python.**
