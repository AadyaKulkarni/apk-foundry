plugins {
    id("com.android.application")
}

android {
    namespace = "dev.apkfoundry.hellokotlin"
    compileSdk = 37

    defaultConfig {
        applicationId = "dev.apkfoundry.hellokotlin"
        minSdk = 24
        targetSdk = 37
        versionCode = 1
        versionName = "1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.core:core-ktx:1.20.0")
}
